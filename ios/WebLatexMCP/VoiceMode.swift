import AVFoundation
import Observation
import Speech
import SwiftUI

/// Live on-device/system speech recognition backed by `AVAudioEngine` + `SFSpeechRecognizer`.
/// Shared by the inline composer mic button and the full-screen hands-free `VoiceModeSheet`.
@MainActor @Observable
final class SpeechRecorder {
    private(set) var isListening = false
    private(set) var transcript = ""
    private(set) var level: Float = 0
    private(set) var error: String?
    /// When the silence auto-send timer will fire (nil when not armed).
    private(set) var autoSendDeadline: Date?
    static let silenceWindow: TimeInterval = 1.8

    private let audioEngine = AVAudioEngine()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var recognizer: SFSpeechRecognizer?
    private var silenceTimer: Task<Void, Never>?
    private var hasTap = false
    private var lastSpeechAt: ContinuousClock.Instant?
    private var onFinalUtterance: ((String) -> Void)?
    private var onPartial: ((String) -> Void)?
    private var autoSubmit = false

    /// Run Obj-C callbacks in `nonisolated` static helpers so Swift never infers `@MainActor`
    /// isolation (which triggers a runtime `_dispatch_assert_queue_fail` crash on audio/TCC queues).
    private nonisolated static func requestSpeechAuthorization() async -> SFSpeechRecognizerAuthorizationStatus {
        await withCheckedContinuation { cont in
            SFSpeechRecognizer.requestAuthorization { status in
                cont.resume(returning: status)
            }
        }
    }

    private nonisolated static func installInputTap(
        on input: AVAudioInputNode,
        format: AVAudioFormat?,
        request: SFSpeechAudioBufferRecognitionRequest,
        onLevel: @escaping @Sendable (Float) -> Void
    ) {
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            request.append(buffer)
            let rms = Self.computeRMS(buffer)
            onLevel(min(1, max(0, rms * 14)))
        }
    }

    private nonisolated static func startRecognitionTask(
        recognizer: SFSpeechRecognizer,
        request: SFSpeechAudioBufferRecognitionRequest,
        onEvent: @escaping @Sendable (String?, Bool, Error?) -> Void
    ) -> SFSpeechRecognitionTask {
        recognizer.recognitionTask(with: request) { result, err in
            onEvent(result?.bestTranscription.formattedString, result?.isFinal ?? false, err)
        }
    }

    /// Request microphone + speech recognition authorization. Returns nil when granted.
    private func requestPermissions() async -> String? {
        let speechStatus = await Self.requestSpeechAuthorization()
        switch speechStatus {
        case .authorized:
            break
        case .denied, .restricted:
            return "Speech recognition is off. Enable it in Settings → Privacy & Security → Speech Recognition."
        case .notDetermined:
            return "Speech recognition permission was not granted."
        @unknown default:
            return "Speech recognition is unavailable on this device."
        }

        let micAllowed = await AVAudioApplication.requestRecordPermission()
        if !micAllowed {
            return "Microphone access is off. Enable it in Settings → Privacy & Security → Microphone."
        }
        return nil
    }

    func start(
        autoSubmit: Bool,
        onPartial: ((String) -> Void)? = nil,
        onFinalUtterance: ((String) -> Void)? = nil
    ) async {
        stop()
        error = nil
        transcript = ""
        level = 0
        self.autoSubmit = autoSubmit
        self.onPartial = onPartial
        self.onFinalUtterance = onFinalUtterance

        if let problem = await requestPermissions() {
            error = problem
            return
        }

        guard let recognizer = SFSpeechRecognizer(locale: .autoupdatingCurrent), recognizer.isAvailable else {
            error = "Speech recognition is currently unavailable."
            return
        }
        self.recognizer = recognizer

        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothHFP])
            try session.setActive(true, options: .notifyOthersOnDeactivation)
            guard session.isInputAvailable else {
                self.error = "No microphone input is available on this device."
                stop()
                return
            }

            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            self.recognitionRequest = request

            // Guard hardware format before installing the tap, then pass `format: nil` so
            // AVAudioEngine uses the native input bus format instead of throwing SetOutputFormat.
            let input = audioEngine.inputNode
            let hwFormat = input.inputFormat(forBus: 0)
            guard hwFormat.sampleRate > 0 && hwFormat.channelCount > 0 else {
                self.error = "Microphone format is not ready yet. Try again."
                stop()
                return
            }

            if hasTap {
                input.removeTap(onBus: 0)
                hasTap = false
            }
            Self.installInputTap(on: input, format: nil, request: request) { [weak self] level in
                Task { @MainActor [weak self] in
                    guard let self, self.isListening else { return }
                    self.level = level
                }
            }
            hasTap = true

            audioEngine.prepare()
            try audioEngine.start()
            isListening = true
            lastSpeechAt = nil

            recognitionTask = Self.startRecognitionTask(recognizer: recognizer, request: request) { [weak self] text, isFinal, err in
                Task { @MainActor [weak self] in
                    guard let self, self.isListening else { return }
                    if let text, text != self.transcript {
                        self.transcript = text
                        self.onPartial?(text)
                        self.lastSpeechAt = .now
                        if self.autoSubmit { self.armSilenceTimer() }
                    }
                    if isFinal, self.autoSubmit {
                        let spoken = (text ?? self.transcript).trimmingCharacters(in: .whitespacesAndNewlines)
                        self.stop()
                        if !spoken.isEmpty { self.onFinalUtterance?(spoken) }
                    }
                    if let err, self.isListening {
                        // Cancellation errors arrive naturally when stopping.
                        let ns = err as NSError
                        if ns.code != 216 && ns.code != 203 && ns.code != 1110 {
                            self.error = err.localizedDescription
                        }
                        self.stop()
                    }
                }
            }
        } catch {
            self.error = error.localizedDescription
            stop()
        }
    }

    func stop() {
        silenceTimer?.cancel()
        silenceTimer = nil
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        if hasTap {
            audioEngine.inputNode.removeTap(onBus: 0)
            hasTap = false
        }
        audioEngine.reset()
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        isListening = false
        level = 0
        autoSendDeadline = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func armSilenceTimer() {
        silenceTimer?.cancel()
        autoSendDeadline = Date().addingTimeInterval(Self.silenceWindow)
        silenceTimer = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(Int(Self.silenceWindow * 1000)))
            guard let self, !Task.isCancelled, self.isListening else { return }
            let text = self.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else {
                self.autoSendDeadline = nil
                return
            }
            self.stop()
            self.onFinalUtterance?(text)
        }
    }

    private nonisolated static func computeRMS(_ buffer: AVAudioPCMBuffer) -> Float {
        guard buffer.format.commonFormat == .pcmFormatFloat32,
              let data = buffer.floatChannelData?[0]
        else { return 0 }
        let count = Int(buffer.frameLength)
        guard count > 0 else { return 0 }
        var sum: Float = 0
        for i in 0..<count {
            let s = data[i]
            sum += s * s
        }
        return sqrt(sum / Float(count))
    }
}

/// Optional text-to-speech playback for hands-free Voice Mode replies.
@MainActor @Observable
final class SpeechSpeaker: NSObject, AVSpeechSynthesizerDelegate {
    private(set) var isSpeaking = false
    private let synthesizer = AVSpeechSynthesizer()

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    func speak(_ text: String) {
        stop()
        let cleaned = Self.plainSpeechText(from: text)
        guard !cleaned.isEmpty else { return }
        let session = AVAudioSession.sharedInstance()
        // `.playback` ignores the Ring/Silent switch and plays through the main loudspeaker.
        try? session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
        try? session.setActive(true, options: [])
        let utterance = AVSpeechUtterance(string: cleaned)
        utterance.voice = AVSpeechSynthesisVoice(language: AVSpeechSynthesisVoice.currentLanguageCode())
            ?? AVSpeechSynthesisVoice(language: "en-US")
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        utterance.volume = 1.0
        isSpeaking = true
        synthesizer.speak(utterance)
    }

    /// Strip Markdown fences/symbols so spoken replies sound natural instead of reading punctuation.
    private static func plainSpeechText(from markdown: String) -> String {
        var text = markdown
        text = text.replacingOccurrences(of: #"```[\s\S]*?```"#, with: " (code block omitted) ", options: .regularExpression)
        text = text.replacingOccurrences(of: #"\[([^\]]+)\]\([^)]+\)"#, with: "$1", options: .regularExpression)
        text = text.replacingOccurrences(of: #"`([^`]+)`"#, with: "$1", options: .regularExpression)
        text = text.replacingOccurrences(of: #"(?m)^#{1,6}\s*"#, with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: #"(\*\*|__|~~|\*|_)"#, with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func stop() {
        if synthesizer.isSpeaking || synthesizer.isPaused {
            synthesizer.stopSpeaking(at: .immediate)
        }
        isSpeaking = false
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in self.isSpeaking = false }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor in self.isSpeaking = false }
    }
}

/// Full-screen conversational Voice Mode sheet with unmistakable turn states:
/// Listening (with live auto-send countdown ring) -> Sending -> Sent (checkmark confirmation)
/// -> Thinking (animated ring + elapsed timer) -> Writing -> Speaking / Answered -> Ready.
struct VoiceModeSheet: View {
    private enum Phase: Equatable {
        case ready
        case listening
        case sending
        case sent
        case thinking
        case writing
        case speaking
        case answered
        case needsChat
        case error(String)
    }

    let chat: ChatModel
    let paperName: String
    let agentName: String
    @Environment(\.dismiss) private var dismiss
    @State private var recorder = SpeechRecorder()
    @State private var speaker = SpeechSpeaker()
    @State private var readAloud = true
    @State private var sendingTurn = false
    @State private var sentPrompt: String?
    @State private var sentAt: Date?
    @State private var showSentFlash = false
    @State private var turnCompleted = false
    @State private var baselineRowID: String?
    @State private var lastSpokenRowID: String?
    @State private var sendError: String?
    @State private var awaitingReply = false

    /// Only show assistant text produced AFTER the user submitted this voice turn.
    private var currentTurnReply: String {
        if let live = chat.page?.live, !live.isEmpty { return live }
        guard sentPrompt != nil else { return "" }
        if let base = baselineRowID, let idx = chat.rows.firstIndex(where: { $0.id == base }) {
            for row in chat.rows[(idx + 1)...].reversed() {
                if case .text(let t) = row.item, !t.isEmpty { return t }
            }
            return ""
        }
        for row in chat.rows.reversed() {
            if case .text(let t) = row.item, !t.isEmpty { return t }
        }
        return ""
    }

    private var hasNewReply: Bool {
        if let base = baselineRowID, let idx = chat.rows.firstIndex(where: { $0.id == base }) {
            return chat.rows[(idx + 1)...].contains { if case .text(let t) = $0.item { return !t.isEmpty }; return false }
        }
        return sentPrompt != nil && chat.rows.contains { if case .text(let t) = $0.item { return !t.isEmpty }; return false }
    }

    private var phase: Phase {
        if let err = recorder.error { return .error(err) }
        if let err = sendError { return .error(err) }
        if sendingTurn { return .sending }
        if recorder.isListening { return .listening }
        if speaker.isSpeaking { return .speaking }
        if chat.ask != nil { return .needsChat }
        if chat.status.isBusy {
            return chat.page?.live.isEmpty == false ? .writing : .thinking
        }
        if showSentFlash { return .sent }
        if awaitingReply && !turnCompleted { return .thinking }
        if turnCompleted || hasNewReply { return .answered }
        return .ready
    }

    private var accentColor: Color {
        switch phase {
        case .listening: return .blue
        case .sending, .sent: return .green
        case .thinking: return .orange
        case .writing: return .indigo
        case .speaking, .answered: return .teal
        case .needsChat: return .orange
        case .error: return .red
        case .ready: return .secondary
        }
    }

    private var iconName: String {
        switch phase {
        case .listening: return "waveform"
        case .sending: return "arrow.up"
        case .sent, .answered: return "checkmark"
        case .thinking: return "sparkles"
        case .writing: return "text.cursor"
        case .speaking: return "speaker.wave.2.fill"
        case .needsChat: return "hand.raised.fill"
        case .error: return "exclamationmark.triangle.fill"
        case .ready: return "mic.fill"
        }
    }

    private var subtitle: String {
        switch phase {
        case .listening:
            return recorder.transcript.isEmpty ? "Speak naturally" : "Pause to send · Tap orb to send now"
        case .sending:
            return "Delivering to \(agentName)…"
        case .sent:
            return "Waiting for \(agentName) to start…"
        case .thinking:
            return "Tap Stop to cancel"
        case .writing:
            return "\(agentName) is replying live"
        case .speaking:
            return "Tap orb to interrupt & speak"
        case .answered:
            return "Tap mic to ask a follow-up"
        case .needsChat:
            return "Open Chat to answer the card"
        case .error:
            return "Tap mic to try again"
        case .ready:
            return "Tap mic to start speaking"
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            // Top bar: paper + agent badge + close
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(paperName).font(.headline).lineLimit(1)
                    HStack(spacing: 5) {
                        Circle().fill(accentColor).frame(width: 7, height: 7)
                        Text("Voice Mode · \(agentName)").font(.caption).foregroundStyle(.secondary)
                    }
                }
                Spacer()
                Button {
                    dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 32, height: 32)
                        .background(Color(.secondarySystemBackground), in: .circle)
                }
                .accessibilityLabel("Close Voice Mode")
            }
            .padding(.horizontal, 20)
            .padding(.top, 16)
            .padding(.bottom, 8)

            Spacer(minLength: 16)

            // Center orb + unmistakable live state
            TimelineView(.periodic(from: .now, by: 0.08)) { timeline in
                let now = timeline.date
                VStack(spacing: 18) {
                    orbView(at: now)
                        .onTapGesture { handleOrbTap() }
                        .accessibilityLabel(orbAccessibilityLabel)

                    VStack(spacing: 6) {
                        Text(headline(at: now))
                            .font(.title3.weight(.semibold))
                            .foregroundStyle(phase == .sent || phase == .answered ? accentColor : .primary)
                            .contentTransition(.numericText())
                            .animation(.easeInOut(duration: 0.2), value: phase)

                        Text(subtitle)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .padding(.horizontal, 24)
                }
            }

            Spacer(minLength: 16)

            // Active turn transcript card (only this turn — never confuses an old reply for a new one)
            turnTranscriptView
                .padding(.horizontal, 16)
                .padding(.bottom, 12)

            // Bottom dock
            dockView
                .padding(.horizontal, 24)
                .padding(.vertical, 14)
        }
        .background(
            LinearGradient(
                colors: [accentColor.opacity(0.08), Color(.systemBackground), Color(.systemBackground)],
                startPoint: .top,
                endPoint: .center
            )
            .animation(.easeInOut(duration: 0.35), value: phase)
            .ignoresSafeArea()
        )
        .task {
            baselineRowID = chat.rows.last?.id
            lastSpokenRowID = baselineRowID
            await startListening()
        }
        .onChange(of: chat.status) { oldStatus, newStatus in
            if awaitingReply && newStatus.isBusy {
                showSentFlash = false
            }
            if awaitingReply && oldStatus.isBusy && !newStatus.isBusy {
                completeTurnIfNeeded()
            }
        }
        .onChange(of: chat.rows.last?.id) { _, _ in
            // Handle fast turns that start and finish between two polls, or tool-then-text updates.
            if awaitingReply && !chat.status.isBusy && hasNewReply {
                completeTurnIfNeeded()
            }
        }
        .onDisappear {
            recorder.stop()
            speaker.stop()
        }
    }

    @ViewBuilder
    private func orbView(at now: Date) -> some View {
        let spinAngle = Angle.degrees(now.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 2.0) * 180)
        let pulse = 1.0 + sin(now.timeIntervalSinceReferenceDate * 4.2) * 0.05
        let listeningScale = 1.0 + CGFloat(recorder.level) * 0.38
        let coreScale: CGFloat = {
            switch phase {
            case .listening: return listeningScale
            case .thinking, .writing, .speaking: return pulse
            case .sent, .answered: return 1.04
            default: return 1.0
            }
        }()
        let autoProgress: Double? = {
            guard phase == .listening, let deadline = recorder.autoSendDeadline else { return nil }
            let remaining = max(0, deadline.timeIntervalSince(now))
            return min(1, max(0, 1 - remaining / SpeechRecorder.silenceWindow))
        }()

        ZStack {
            // Outer halo
            Circle()
                .fill(accentColor.opacity(0.14))
                .frame(width: 174, height: 174)
                .scaleEffect(phase == .listening ? coreScale * 1.12 : coreScale)
                .animation(.easeOut(duration: 0.12), value: coreScale)

            // Auto-send countdown ring (while pausing after speech)
            if let autoProgress {
                Circle()
                    .stroke(Color.primary.opacity(0.08), lineWidth: 5)
                    .frame(width: 146, height: 146)
                Circle()
                    .trim(from: 0, to: autoProgress)
                    .stroke(accentColor, style: StrokeStyle(lineWidth: 5, lineCap: .round))
                    .frame(width: 146, height: 146)
                    .rotationEffect(.degrees(-90))
            }

            // Rotating progress arc while Thinking / Writing / Sending
            if phase == .thinking || phase == .writing || phase == .sending {
                Circle()
                    .trim(from: 0.05, to: 0.72)
                    .stroke(accentColor.opacity(0.85), style: StrokeStyle(lineWidth: 4.5, lineCap: .round))
                    .frame(width: 146, height: 146)
                    .rotationEffect(spinAngle)
            }

            // Core orb
            Circle()
                .fill(accentColor.gradient)
                .frame(width: 112, height: 112)
                .shadow(color: accentColor.opacity(0.32), radius: 14, y: 4)
                .scaleEffect(coreScale)
                .animation(.easeOut(duration: 0.10), value: coreScale)

            Image(systemName: iconName)
                .font(.system(size: 36, weight: .semibold))
                .foregroundStyle(.white)
                .symbolEffect(.bounce, value: phase == .sent || phase == .answered)
        }
        .frame(width: 190, height: 190)
    }

    private func headline(at now: Date) -> String {
        switch phase {
        case .listening:
            if recorder.autoSendDeadline != nil {
                return "Sending in a moment…"
            }
            return recorder.transcript.isEmpty ? "Listening…" : "Heard you…"
        case .sending:
            return "Sending…"
        case .sent:
            return "Message sent"
        case .thinking:
            if let since = sentAt {
                let s = max(1, Int(now.timeIntervalSince(since)))
                return "Thinking · \(s)s"
            }
            return "Thinking…"
        case .writing:
            return "Writing reply…"
        case .speaking:
            return "Speaking…"
        case .answered:
            return "\(agentName) replied"
        case .needsChat:
            return "Needs your answer"
        case .error(let msg):
            return msg
        case .ready:
            return "Ready"
        }
    }

    private var orbAccessibilityLabel: String {
        switch phase {
        case .listening:
            return recorder.transcript.isEmpty ? "Pause listening" : "Send message now"
        case .thinking, .writing:
            return "Stop \(agentName)"
        case .speaking:
            return "Interrupt and speak"
        default:
            return "Start speaking"
        }
    }

    @ViewBuilder
    private var turnTranscriptView: some View {
        let liveDraft = recorder.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        let reply = currentTurnReply

        if !liveDraft.isEmpty || sentPrompt != nil || !reply.isEmpty {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    // User's utterance (live draft OR sent message with checkmark badge)
                    if !liveDraft.isEmpty && recorder.isListening {
                        VStack(alignment: .trailing, spacing: 4) {
                            Text(liveDraft)
                                .font(.body)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 10)
                                .background(Color.blue.opacity(0.14), in: .rect(cornerRadius: 16))
                            Text("Listening…")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .trailing)
                    } else if let sentPrompt {
                        VStack(alignment: .trailing, spacing: 4) {
                            Text(sentPrompt)
                                .font(.body)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 10)
                                .background(Color.accentColor.opacity(0.14), in: .rect(cornerRadius: 16))
                            HStack(spacing: 4) {
                                Image(systemName: sendingTurn ? "clock" : "checkmark.circle.fill")
                                    .foregroundStyle(sendingTurn ? Color.secondary : .green)
                                Text(sendingTurn ? "Sending…" : "Sent")
                            }
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .trailing)
                    }

                    // Assistant's reply for THIS turn only
                    if !reply.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                Text(agentName).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                                if chat.status.isBusy {
                                    ProgressView().controlSize(.mini)
                                } else if turnCompleted {
                                    Image(systemName: "checkmark.circle.fill")
                                        .font(.caption2)
                                        .foregroundStyle(.teal)
                                }
                                Spacer()
                                if !chat.status.isBusy {
                                    Button {
                                        if speaker.isSpeaking {
                                            speaker.stop()
                                        } else {
                                            speaker.speak(reply)
                                        }
                                    } label: {
                                        Image(systemName: speaker.isSpeaking ? "stop.circle.fill" : "speaker.wave.2")
                                            .font(.caption)
                                            .foregroundStyle(speaker.isSpeaking ? Color.teal : .secondary)
                                    }
                                    .accessibilityLabel(speaker.isSpeaking ? "Stop speaking" : "Read reply aloud")
                                }
                            }
                            MarkdownText(text: reply)
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: 16))
                    }
                }
                .padding(.vertical, 4)
            }
            .frame(maxHeight: 230)
        }
    }

    private var dockView: some View {
        HStack(spacing: 28) {
            Button {
                readAloud.toggle()
                if !readAloud { speaker.stop() }
            } label: {
                VStack(spacing: 4) {
                    Image(systemName: readAloud ? "speaker.wave.2.fill" : "speaker.slash.fill")
                        .font(.title3)
                        .frame(width: 48, height: 48)
                        .background(Color(.secondarySystemBackground), in: .circle)
                    Text(readAloud ? "Voice on" : "Muted")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(readAloud ? "Mute spoken replies" : "Read replies aloud")

            // Center primary button
            primaryActionButton

            Button {
                dismiss()
            } label: {
                VStack(spacing: 4) {
                    Image(systemName: "text.bubble")
                        .font(.title3)
                        .frame(width: 48, height: 48)
                        .background(Color(.secondarySystemBackground), in: .circle)
                    Text("Chat")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Return to chat")
        }
    }

    @ViewBuilder
    private var primaryActionButton: some View {
        let trimmed = recorder.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        if phase == .thinking || phase == .writing {
            Button {
                speaker.stop()
                Task { await chat.interrupt() }
            } label: {
                VStack(spacing: 4) {
                    Image(systemName: "stop.fill")
                        .font(.title2)
                        .foregroundStyle(.white)
                        .frame(width: 62, height: 62)
                        .background(Color.red, in: .circle)
                    Text("Stop").font(.caption2.weight(.medium)).foregroundStyle(.red)
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Stop \(agentName)")
        } else if phase == .listening && !trimmed.isEmpty {
            Button {
                recorder.stop()
                Task { await submit(trimmed) }
            } label: {
                VStack(spacing: 4) {
                    Image(systemName: "arrow.up")
                        .font(.title2.bold())
                        .foregroundStyle(.white)
                        .frame(width: 62, height: 62)
                        .background(Color.green, in: .circle)
                    Text("Send").font(.caption2.weight(.medium)).foregroundStyle(.green)
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Send now")
        } else {
            Button {
                handleOrbTap()
            } label: {
                VStack(spacing: 4) {
                    Image(systemName: recorder.isListening ? "mic.slash.fill" : "mic.fill")
                        .font(.title2)
                        .foregroundStyle(.white)
                        .frame(width: 62, height: 62)
                        .background(accentColor == .secondary ? Color.accentColor : accentColor, in: .circle)
                    Text(recorder.isListening ? "Pause" : "Speak")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.secondary)
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(recorder.isListening ? "Pause microphone" : "Start speaking")
        }
    }

    private func handleOrbTap() {
        switch phase {
        case .listening:
            let trimmed = recorder.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                recorder.stop()
                Task { await submit(trimmed) }
            } else {
                recorder.stop()
            }
        case .thinking, .writing:
            speaker.stop()
            Task { await chat.interrupt() }
        default:
            Task { await startListening() }
        }
    }

    private func completeTurnIfNeeded() {
        guard awaitingReply else { return }
        // Only mark the turn completed once a new reply actually arrived (or the agent stopped).
        if !hasNewReply && chat.status.isBusy { return }
        awaitingReply = false
        showSentFlash = false
        turnCompleted = true
        let replyText = currentTurnReply
        let latestTextRowID = chat.rows.last(where: {
            if case .text(let t) = $0.item { return !t.isEmpty }
            return false
        })?.id
        if readAloud, !replyText.isEmpty, latestTextRowID != lastSpokenRowID {
            lastSpokenRowID = latestTextRowID
            speaker.speak(replyText)
        }
    }

    private func startListening() async {
        speaker.stop()
        sendError = nil
        showSentFlash = false
        await recorder.start(autoSubmit: true) { spoken in
            Task { await submit(spoken) }
        }
    }

    private func submit(_ text: String) async {
        baselineRowID = chat.rows.last?.id
        sentPrompt = text
        sentAt = Date()
        sendError = nil
        turnCompleted = false
        sendingTurn = true
        awaitingReply = true
        let ok = await chat.send(text, viaVoice: true)
        sendingTurn = false
        if ok {
            showSentFlash = true
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(1600))
                if showSentFlash && !chat.status.isBusy {
                    showSentFlash = false
                }
            }
        } else {
            awaitingReply = false
            showSentFlash = false
            sendError = chat.actionProblem ?? "Could not send message."
        }
    }
}
