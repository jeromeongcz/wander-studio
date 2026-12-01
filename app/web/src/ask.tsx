import { useEffect, useRef, useState } from 'react';
import { Icon } from './ui';

export interface Question {
  title: string;
  /** Plain text; a blank line starts a new paragraph. */
  message: string;
  /** The words on the button that goes ahead. */
  confirm: string;
  /** Going ahead sends an AI request, so it uses tokens. */
  ai?: boolean;
  /** Going ahead deletes or removes something. */
  danger?: boolean;
  /** Show a text box, starting with this value. */
  input?: string;
}
type Pending = Question & { answer: (text: string | null) => void };

let show: ((q: Pending) => void) | null = null;

/** The app's own confirmation popup. Resolves true only when the person presses the go-ahead button. */
export function ask(q: Question): Promise<boolean> {
  return open(q).then((text) => text !== null);
}
/** The same popup with a text box. Resolves what was typed (possibly empty), or null when cancelled. */
export function askText(q: Omit<Question, 'input'> & { value?: string }): Promise<string | null> {
  return open({ ...q, input: q.value ?? '' });
}
function open(q: Question): Promise<string | null> {
  return new Promise((answer) => {
    if (!show) return answer(null); // nothing can ask the person, so nothing goes ahead
    show({ ...q, answer });
  });
}

/** Mounted once. A native <dialog> traps focus, closes on Escape and sits above other popups, including full-screen ones. */
export function AskHost() {
  const [queue, setQueue] = useState<Pending[]>([]);
  const box = useRef<HTMLDialogElement>(null);
  const q = queue[0];

  useEffect(() => {
    show = (next) => setQueue((all) => [...all, next]);
    // leaving the screen answers "no" to anything still open; a jump to a scene within it does not
    const screen = () => location.hash.replace(/(.)#.*$/, '$1');
    let at = screen();
    const leave = () => { if (screen() === at) return; at = screen(); setQueue((all) => { all.forEach((p) => p.answer(null)); return []; }); };
    window.addEventListener('hashchange', leave);
    return () => { show = null; window.removeEventListener('hashchange', leave); };
  }, []);
  useEffect(() => { if (q && box.current && !box.current.open) box.current.showModal(); }, [q]);

  if (!q) return null;
  const done = (yes: boolean) => { const text = box.current?.querySelector('textarea')?.value ?? ''; box.current?.close(); q.answer(yes ? text : null); setQueue((all) => all.filter((p) => p !== q)); };
  return (
    <dialog key={q.title + q.message} ref={box} className={`ask${q.danger ? ' ask-danger' : ''}`} aria-labelledby="ask-title" aria-describedby="ask-text"
      onCancel={(e) => { e.preventDefault(); done(false); }}
      onClick={(e) => { if (e.target === e.currentTarget) done(false); }}>
      <div className="ask-body">
        <span className="ask-icon" aria-hidden="true"><Icon name={q.ai ? 'spark' : q.danger ? 'trash' : 'alert'} /></span>
        <h3 id="ask-title">{q.title}</h3>
        {q.ai && <span className="ask-tag">Uses AI tokens</span>}
        <div id="ask-text" className="ask-text">{q.message.split('\n\n').map((p) => <p key={p}>{p}</p>)}</div>
        {q.input !== undefined && <textarea className="ask-input" rows={2} autoFocus aria-labelledby="ask-title" defaultValue={q.input} />}
        <div className="ask-actions">
          {/* without a text box Cancel takes focus, so a stray Enter never spends tokens or removes anything */}
          <button type="button" className="btn" autoFocus={q.input === undefined} onClick={() => done(false)}>Cancel</button>
          <button type="button" className={`btn ${q.danger ? 'btn-danger' : 'btn-primary'}`} onClick={() => done(true)}>{q.ai && <Icon name="spark" small />} {q.confirm}</button>
        </div>
      </div>
    </dialog>
  );
}
