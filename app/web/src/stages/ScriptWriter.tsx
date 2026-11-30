import { useState } from 'react';
import { api } from '../api';
import { withReopen } from '../actions';
import { useProject } from '../pages/Project';
import { useAsync } from '../hooks';
import { Btn, Card, CopyBtn, Field, Icon, Loading, Modal, Pill, useToast } from '../ui';
import { langName } from '../types';
import { startTask, useTask } from '../progress';
import { ConfigSaveBar, CreativeConfigPanel, useCreativeConfig } from './CreativeConfig';

const lengthLabel = (s: number) => (s < 60 ? `${s} sec` : s % 60 === 0 ? `${s / 60} min` : `${Math.floor(s / 60)} min ${s % 60} sec`);

/** Choose how long and what shape the video is, then have Claude write narration and a detailed visual brief from the approved topic. */

export function ScriptWriterCard({ artifactId, hasText, onWritten }: { artifactId: string; hasText: boolean; onWritten: () => void }) {
  const { project, find, reload } = useProject();
  const research = find('research')!;
  const approved = research.state === 'approved';
  const topic = useAsync(() => api.get<any>(`/artifacts/${research.id}`), [research.id, research.current_version_id]);
  const status = useAsync(() => api.get<any>('/research/status'), []);
  const { push, fail } = useToast();
  // length, scenes, dimensions, cinematic direction, illustration and animation settings and writer instructions are the project's one shared
  // Creative Studio configuration: the same values as on the Plan tab, saved before anything is sent
  const cfg = useCreativeConfig();
  const seconds = cfg.draft?.seconds ?? 45;
  const scenes = cfg.scenes;
  const notes = cfg.draft?.notes ?? '';
  const writing = !!useTask(artifactId);
  const [manual, setManual] = useState(false);
  const valid = !!cfg.draft && cfg.errors.length === 0;

  const generate = async () => {
    if (hasText && !confirm('Replace the current script with a new one?\n\nThe current version stays in History.')) return;
    if (!sessionStorage.getItem('wander-cc-script-ok-2')) {
      if (!confirm('This asks Claude Code on this computer to write the script, using your Claude plan.\n\nIt gets no tools. Only the topic, its facts, the category, length, format, language, your cinematic direction (including any custom text) and your notes are sent.\n\nContinue?')) return;
      sessionStorage.setItem('wander-cc-script-ok-2', '1');
    }
    if (!(await cfg.save())) return;
    const done = startTask(artifactId, 'Writing the script…', `${scenes} scenes for a ${lengthLabel(seconds)} video. This can take a few minutes.`);
    try {
      const r: any = await withReopen((reopen) => api.post(`/artifacts/${artifactId}/script/generate`, { seconds, scenes, notes: notes || undefined, reopen }));
      push(r.sections === r.requested ? 'ok' : 'warn', r.sections === r.requested ? `Script written: ${r.sections} scenes. Read it, edit it, then submit it for review.` : `Script written with ${r.sections} scenes, not the ${r.requested} you asked for. Add or remove scenes, or rewrite.`);
      reportDirections(push, r);
      onWritten();
    } finally {
      done();
    }
  };

  return (
    <Card title="Write the script from your topic">
      <div className="stack">
        <div className="callout">
          <span className="icon-wrap"><Icon name="spark" /></span>
          <div className="grow">
            <h3>{topic.data?.content?.topic ?? project.name}</h3>
            {topic.data?.content?.angle && <p className="muted small" style={{ margin: '4px 0 6px' }}>{topic.data.content.angle}</p>}
            <div className="row gap wrap">
              <Pill tone={approved ? 'good' : 'warn'}>{approved ? 'Approved topic' : 'Topic not approved yet'}</Pill>
              {topic.data?.content && <Pill>{topic.data.content.claims.length} facts</Pill>}
              <Pill>{langName(project.languages[0] ?? 'en')}</Pill>
            </div>
          </div>
        </div>

        <CreativeConfigPanel defaultOpen />
        <ConfigSaveBar />

        {!approved && <div className="notice warn">Approve the topic first (step 1). The script is written only from the approved research.</div>}
        {status.data && !status.data.loggedIn && <div className="notice warn"><strong>{status.data.detail}.</strong> {status.data.fix}</div>}
        {status.error && <div className="notice bad">Could not check Claude Code. Restart the server (<code>npm start</code>) and refresh.</div>}
        <div className="row gap wrap">
          <Btn kind="primary" disabled={!approved || !valid || writing || !status.data?.loggedIn} busy={writing} onClick={generate}><Icon name="spark" small /> {writing ? 'Writing the script…' : hasText ? 'Rewrite script' : 'Generate script'}</Btn>
          <Btn disabled={!approved || !valid || writing} onClick={async () => { if (await cfg.save()) setManual(true); }}>Use a prompt instead…</Btn>
          <span className="muted small">{writing ? 'This can take a few minutes. Keep this page open.' : 'You get narration plus setting, characters, action, shot, mood and props for every scene.'}</span>
        </div>
      </div>
      {manual && <ManualScript artifactId={artifactId} seconds={seconds} scenes={scenes} notes={notes} onClose={() => setManual(false)} onDone={() => { setManual(false); onWritten(); }} />}
    </Card>
  );
}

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
