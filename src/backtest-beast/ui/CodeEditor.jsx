import { useEffect, useRef } from 'react';
import { Play } from 'lucide-react';
import { EditorState, Annotation, Prec } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLineGutter, highlightSpecialChars, drawSelection, dropCursor, rectangularSelection, crosshairCursor, highlightActiveLine } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { indentOnInput, syntaxHighlighting, HighlightStyle, bracketMatching, foldGutter, foldKeymap, indentUnit } from '@codemirror/language';
import { closeBrackets, closeBracketsKeymap, autocompletion, completionKeymap, completeFromList } from '@codemirror/autocomplete';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { lintGutter, lintKeymap, setDiagnostics } from '@codemirror/lint';
import { javascript } from '@codemirror/lang-javascript';
import { tags as t } from '@lezer/highlight';

const External = Annotation.define();

const theme = EditorView.theme(
  {
    '&': { color: 'var(--bb-text)', backgroundColor: 'var(--bb-bg)', height: '100%', fontSize: '12px' },
    '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', lineHeight: '1.55' },
    '.cm-content': { caretColor: 'var(--bb-accent)', padding: '6px 0' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--bb-accent)' },
    '&.cm-focused': { outline: 'none' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'color-mix(in srgb, var(--bb-accent) 28%, transparent)' },
    '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--bb-panel-2) 60%, transparent)' },
    '.cm-gutters': { backgroundColor: 'var(--bb-panel)', color: 'var(--bb-muted)', border: 'none', borderRight: '1px solid var(--bb-border)' },
    '.cm-activeLineGutter': { backgroundColor: 'var(--bb-panel-2)', color: 'var(--bb-text)' },
    '.cm-foldPlaceholder': { backgroundColor: 'var(--bb-panel-2)', border: '1px solid var(--bb-border)', color: 'var(--bb-muted)' },
    '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: 'color-mix(in srgb, var(--bb-accent) 22%, transparent)', outline: '1px solid color-mix(in srgb, var(--bb-accent) 50%, transparent)' },
    '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--bb-accent) 25%, transparent)' },
    '.cm-tooltip': { backgroundColor: 'var(--bb-panel-2)', border: '1px solid var(--bb-border)', color: 'var(--bb-text)' },
    '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--bb-accent)', color: 'var(--bb-bg)' },
    '.cm-panels': { backgroundColor: 'var(--bb-panel)', color: 'var(--bb-text)', borderColor: 'var(--bb-border)' },
    '.cm-panel input, .cm-panel button': { backgroundColor: 'var(--bb-panel-2)', color: 'var(--bb-text)', border: '1px solid var(--bb-border)', borderRadius: '3px' },
    '.cm-diagnostic-error': { borderLeft: '3px solid var(--bb-down)' },
    '.cm-lintRange-error': { backgroundImage: 'none', textDecoration: 'underline wavy var(--bb-down)' },
    '.cm-lintLine-error': { backgroundColor: 'color-mix(in srgb, var(--bb-down) 12%, transparent)' },
  },
  { dark: true },
);

const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword], color: '#c792ea' },
  { tag: [t.string, t.special(t.string), t.regexp], color: '#a5d6a7' },
  { tag: [t.number, t.bool, t.null], color: '#f2a65a' },
  { tag: [t.lineComment, t.blockComment], color: 'var(--bb-muted)', fontStyle: 'italic' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName))], color: '#82aaff' },
  { tag: [t.definition(t.variableName), t.definition(t.propertyName)], color: 'var(--bb-text)' },
  { tag: [t.propertyName], color: '#89ddff' },
  { tag: [t.operator, t.punctuation, t.bracket], color: 'var(--bb-muted)' },
  { tag: [t.className, t.typeName], color: '#ffcb6b' },
  { tag: t.invalid, color: 'var(--bb-down)' },
]);

const IND = 'sma ema wma rma stdev rsi macd bollinger atr donchian stoch adx roc zscore highest lowest vwap obv change returns'.split(' ');
const UTIL = 'gt lt crossOver crossUnder where hold shift fill and or not'.split(' ');
const completions = [
  ...IND.map((n) => ({ label: 'ind.' + n, type: 'function', detail: 'indicator' })),
  ...UTIL.map((n) => ({ label: 'util.' + n, type: 'function', detail: 'helper' })),
  ...['t', 'o', 'h', 'l', 'c', 'v'].map((n) => ({ label: 'data.' + n, type: 'property', detail: 'Float64Array' })),
  { label: 'params', type: 'variable' }, { label: 'export const params', type: 'keyword' }, { label: 'export function strategy', type: 'keyword' },
];

function toDiagnostics(state, errors) {
  const out = [];
  for (const e of errors || []) {
    const n = Math.min(Math.max(1, Math.floor(e.line) || 1), state.doc.lines);
    const line = state.doc.line(n);
    out.push({ from: line.from, to: Math.max(line.to, line.from), severity: e.severity || 'error', message: String(e.message ?? 'Error') });
  }
  return out;
}

/** @param {{ value:string, onChange?:(v:string)=>void, onRun?:()=>void, errors?:{line:number,message:string}[], height?:number|string, fileName?:string, running?:boolean }} props */
export default function CodeEditor({ value = '', onChange, onRun, errors, height = 420, fileName = 'strategy.js', running = false }) {
  const host = useRef(null);
  const view = useRef(null);
  const cb = useRef({ onChange, onRun });
  cb.current = { onChange, onRun };
  const errRef = useRef(errors);
  errRef.current = errors;

  useEffect(() => {
    const runKey = Prec.highest(keymap.of([{ key: 'Mod-Enter', preventDefault: true, run: () => { cb.current.onRun?.(); return true; } }]));
    const state = EditorState.create({
      doc: value,
      extensions: [
        runKey,
        lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), history(), foldGutter(), drawSelection(), dropCursor(),
        EditorState.allowMultipleSelections.of(true), indentOnInput(), indentUnit.of('  '), bracketMatching(), closeBrackets(),
        autocompletion({ override: [(ctx) => { const w = ctx.matchBefore(/[\w.]+/); if (!w || (w.from === w.to && !ctx.explicit)) return null; return completeFromList(completions)(ctx); }] }),
        rectangularSelection(), crosshairCursor(), highlightActiveLine(), highlightSelectionMatches(), lintGutter(),
        keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, ...lintKeymap, indentWithTab]),
        javascript(), theme, syntaxHighlighting(highlight),
        EditorView.updateListener.of((u) => {
          if (u.docChanged && !u.transactions.some((tr) => tr.annotation(External))) cb.current.onChange?.(u.state.doc.toString());
        }),
      ],
    });
    view.current = new EditorView({ state, parent: host.current });
    view.current.dispatch(setDiagnostics(view.current.state, toDiagnostics(view.current.state, errRef.current)));
    return () => { view.current?.destroy(); view.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Controlled value: only touch the doc when it differs from the editor (keeps cursor while typing).
  useEffect(() => {
    const v = view.current;
    if (!v) return;
    const cur = v.state.doc.toString();
    if (cur === value) return;
    const sel = v.state.selection.main;
    const head = Math.min(sel.head, value.length), anchor = Math.min(sel.anchor, value.length);
    v.dispatch({ changes: { from: 0, to: cur.length, insert: value }, selection: { anchor, head }, annotations: External.of(true) });
  }, [value]);

  useEffect(() => {
    const v = view.current;
    if (v) v.dispatch(setDiagnostics(v.state, toDiagnostics(v.state, errors)));
  }, [errors, value]);

  const hasErr = !!errors?.length;
  return (
    <div className="flex flex-col overflow-hidden rounded border border-[var(--bb-border)] bg-[var(--bb-panel)] text-[var(--bb-text)]" style={{ height }}>
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-[var(--bb-border)] bg-[var(--bb-panel-2)] px-2.5">
        <span className="font-mono text-[11px]">{fileName}</span>
        {hasErr && <span className="truncate text-[11px] text-[var(--bb-down)]">{errors[0].line ? `line ${errors[0].line}: ` : ''}{errors[0].message}</span>}
        <button type="button" onClick={() => onRun?.()} disabled={running} title="Run (Ctrl/Cmd+Enter)"
          className="ml-auto inline-flex h-6 items-center gap-1 rounded bg-[var(--bb-accent)] px-2.5 text-[11px] font-medium text-[var(--bb-bg)] hover:brightness-110 disabled:opacity-50">
          <Play size={11} /> {running ? 'Running' : 'Run'} <span className="opacity-60">Ctrl+Enter</span>
        </button>
      </div>
      <div ref={host} className="min-h-0 flex-1 overflow-hidden" />
    </div>
  );
}
