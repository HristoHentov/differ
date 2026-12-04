import { EditorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

export const editorTheme = EditorView.theme(
  {
    "&": {
      backgroundColor: "#1c2128",
      color: "var(--fg)",
      height: "100%",
      fontSize: "12.5px",
    },
    ".cm-scroller": {
      fontFamily: "var(--mono)",
      lineHeight: "1.55",
    },
    ".cm-content": { caretColor: "var(--fg-hi)" },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--fg-hi)" },
    ".cm-gutters": {
      backgroundColor: "#1c2128",
      color: "#636e7b",
      border: "none",
    },
    ".cm-lineNumbers .cm-gutterElement": { cursor: "pointer", padding: "0 8px 0 12px" },
    ".cm-lineNumbers .cm-gutterElement:hover": { color: "var(--fg-hi)" },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection":
      { backgroundColor: "#2d4f7c80 !important" },
    ".cm-activeLine": { backgroundColor: "#2d333b55" },
    ".cm-activeLineGutter": { backgroundColor: "#2d333b55", color: "var(--fg)" },
    // Merge view (the `&` prefix matters: .cm-merge-a is on the editor root).
    "&.cm-merge-b .cm-changedLine, .cm-changedLine": { backgroundColor: "#46954a26" },
    "&.cm-merge-a .cm-changedLine, .cm-deletedChunk": { backgroundColor: "#e5534b26" },
    "&.cm-merge-b .cm-changedText": { background: "#46954a66" },
    "&.cm-merge-a .cm-changedText, .cm-deletedChunk .cm-deletedText": { background: "#e5534b66" },
    ".cm-insertedLine": { backgroundColor: "#46954a26" },
    "del.cm-deletedText, .cm-deletedChunk del": { textDecoration: "none" },
    "&.cm-merge-b .cm-changedLineGutter, .cm-changedLineGutter": { background: "#57ab5a", width: "3px" },
    "&.cm-merge-a .cm-changedLineGutter, .cm-deletedLineGutter": { background: "#e5534b", width: "3px" },
    ".cm-changeGutter": { width: "3px", paddingLeft: "0" },
    ".cm-collapsedLines": {
      background: "var(--bg2)",
      color: "var(--dim)",
      borderTop: "1px solid var(--line)",
      borderBottom: "1px solid var(--line)",
      padding: "3px 12px",
      fontFamily: "var(--ui)",
      fontSize: "11.5px",
      cursor: "pointer",
    },
    ".cm-collapsedLines:before, .cm-collapsedLines:after": { display: "none" },
    ".cm-searchMatch": { backgroundColor: "#c6902655", outline: "1px solid #c6902699" },
    ".cm-searchMatch-selected": { backgroundColor: "#c69026aa" },
    ".cm-selectionMatch": { backgroundColor: "#c6902633" },
    ".cm-panels": { backgroundColor: "var(--bg2)", color: "var(--fg)", borderBottom: "1px solid var(--line)" },
    ".cm-panels input, .cm-panels button": { fontFamily: "var(--ui)", fontSize: "12px" },
    ".cm-textfield": {
      background: "var(--bg)",
      border: "1px solid var(--line)",
      color: "var(--fg-hi)",
      borderRadius: "4px",
    },
    ".cm-button": {
      backgroundImage: "none",
      background: "var(--bg3)",
      border: "1px solid var(--line)",
      color: "var(--fg)",
      borderRadius: "6px",
    },
    ".cm-flash": { backgroundColor: "#c6902633" },
    ".cm-vim-panel": { fontFamily: "var(--mono)", fontSize: "12px", padding: "2px 8px" },
    ".cm-fat-cursor": { background: "#539bf588 !important" },
    "&:not(.cm-focused) .cm-fat-cursor": { background: "none !important", outline: "solid 1px #539bf588" },
  },
  { dark: true },
);

export const highlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: [t.keyword, t.modifier, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.moduleKeyword], color: "#f47067" },
    { tag: [t.string, t.special(t.string), t.regexp, t.character], color: "#96d0ff" },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: "#dcbdfb" },
    { tag: [t.typeName, t.className, t.namespace, t.definition(t.typeName)], color: "#f69d50" },
    { tag: [t.number, t.bool, t.null, t.atom], color: "#6cb6ff" },
    { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "#768390", fontStyle: "italic" },
    { tag: [t.propertyName, t.attributeName], color: "#6cb6ff" },
    { tag: [t.tagName, t.heading], color: "#8ddb8c" },
    { tag: t.heading, fontWeight: "bold" },
    { tag: t.invalid, color: "#ff938a" },
    { tag: t.emphasis, fontStyle: "italic" },
    { tag: t.strong, fontWeight: "bold" },
    { tag: t.link, color: "#539bf5", textDecoration: "underline" },
  ]),
);
