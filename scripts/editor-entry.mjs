// What the web UI's Source tab uses of CodeMirror, bundled into ui/vendor/codemirror.js by
// `npm run build:editor`: the page has no build step, and its CSP loads scripts from itself only.
export {
  ChangeSet,
  Compartment,
  EditorSelection,
  EditorState,
  Transaction,
} from '@codemirror/state';
export {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from '@codemirror/view';
export { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
export {
  bracketMatching,
  HighlightStyle,
  StreamLanguage,
  syntaxHighlighting,
} from '@codemirror/language';
export { tags } from '@lezer/highlight';
export { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
export { lintGutter, setDiagnostics } from '@codemirror/lint';
export { stex } from '@codemirror/legacy-modes/mode/stex';
export { diff } from '@codemirror/merge';
