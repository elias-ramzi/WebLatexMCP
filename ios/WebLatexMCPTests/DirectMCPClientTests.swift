import XCTest
@testable import WebLatexMCP

final class DirectMCPClientTests: XCTestCase {
    /// Set WLM_TEST_MCP_URL and WLM_TEST_CODE to run against a real daemon. The normal suite
    /// skips this test; the live simulator run uses a one-time code, never a stored token.
    func testLiveDirectMCPWhenConfigured() async throws {
        let environment = ProcessInfo.processInfo.environment
        let raw = environment["WLM_TEST_MCP_URL"]
        let code = environment["WLM_TEST_CODE"]
        if raw == nil && code == nil {
            throw XCTSkip("Set WLM_TEST_MCP_URL and WLM_TEST_CODE for the live daemon check")
        }
        let endpoint = try XCTUnwrap(URL(string: try XCTUnwrap(raw)))
        let pairingCode = try XCTUnwrap(code)
        let paired = try await DirectMCPClient.pair(endpoint: endpoint, code: pairingCode, name: "Simulator")
        let client = DirectMCPClient(endpoint: endpoint, token: paired.token)
        do {
            let info = try await client.call("server_info")
            XCTAssertFalse(info.isEmpty)
            let projects = try await client.call("list_projects")
            XCTAssertTrue(projects.contains("demo"), projects)
            let chat = try await client.call("chat_snapshot")
            XCTAssertTrue(chat.contains("demo"), chat)
        } catch {
            await client.close()
            throw error
        }
        await client.close()
    }
}
