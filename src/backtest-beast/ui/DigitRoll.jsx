// Rolling digits for a headline number, reworked from PUDDL3 digit-roll: takes an already formatted string
// ("+124.37%", "-8.2%", "$12,345") and rolls each digit column; signs, separators and units stay static.
// CSS-transition columns instead of motion springs (cheap, no per-digit animation loop); styles in backtest.css (.bb-roll*).
const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

/** @param {{ text:string, className?:string, style?:object }} props */
export default function DigitRoll({ text, className, style }) {
  const chars = [...String(text ?? '')];
  const n = chars.length;
  return (
    <span className={'bb-roll' + (className ? ' ' + className : '')} style={style} aria-label={text} role="text">
      {chars.map((ch, i) => {
        const key = n - i; // keyed from the right so columns keep their place when the length changes
        if (ch < '0' || ch > '9') {
          return (
            <span key={`s${key}`} className="bb-roll-char" aria-hidden="true">
              {ch}
            </span>
          );
        }
        return (
          <span key={`d${key}`} className="bb-roll-digit" aria-hidden="true">
            <span className="bb-roll-col" style={{ transform: `translateY(-${Number(ch)}em)` }}>
              {DIGITS.map((d) => (
                <span key={d}>{d}</span>
              ))}
            </span>
          </span>
        );
      })}
    </span>
  );
}
