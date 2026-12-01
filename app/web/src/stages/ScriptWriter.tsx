import { useState } from 'react';
import { api } from '../api';
import { withReopen } from '../actions';
import { useAsync } from '../hooks';
import { Btn, CopyBtn, Field, Loading, Modal, useToast } from '../ui';

/** Say plainly which of the writer's instructions could not be used. */
function reportDirections(push: (kind: 'ok' | 'warn', text: string, list?: string[]) => void, r: { sections: number; directed?: number; dropped?: string[] }) {
  if ((r.directed ?? 0) < r.sections) push('warn', `${r.sections - (r.directed ?? 0)} scene(s) came without camera and style directions; automatic ones will be used.`);
  if (r.dropped?.length) push('warn', 'Some directions were not understood and were left out', r.dropped);
}

export function ManualScript({ artifactId, seconds, scenes, notes, onClose, onDone }: { artifactId: string; seconds: number; scenes: number; notes: string; onClose: () => void; onDone: () => void }) {
  const { push } = useToast();
  const prompt = useAsync(() => api.post<{ prompt: string }>(`/artifacts/${artifactId}/script/prompt`, { seconds, scenes, notes }), []);
  const [text, setText] = useState('');
  return (
    <Modal title="Write the script with a prompt" wide onClose={onClose}>
      <div className="stack">
        <p className="muted small" style={{ margin: 0 }}>1) Copy the prompt into any AI. 2) Paste its JSON answer below. It is checked before it is saved.</p>
        {prompt.error ? <div className="notice bad">{prompt.error.message}</div> : !prompt.data ? <Loading /> : <><div className="row gap"><CopyBtn text={prompt.data.prompt} label="Copy prompt" /></div><pre>{prompt.data.prompt}</pre></>}
        <Field label="Paste the answer here" wide><textarea style={{ minHeight: 160 }} value={text} onChange={(e) => setText(e.target.value)} placeholder='{"title":"","characters":[],"sections":[]}' /></Field>
        <div className="row gap">
          <Btn kind="primary" disabled={!text.trim()} onClick={async () => { const r: any = await withReopen((reopen) => api.post(`/artifacts/${artifactId}/script/import`, { text, seconds, scenes, reopen })); push('ok', `Script imported: ${r.sections} scenes`); reportDirections(push, r); onDone(); }}>Import script</Btn>
          <Btn kind="ghost" onClick={onClose}>Cancel</Btn>
        </div>
      </div>
    </Modal>
  );
}
