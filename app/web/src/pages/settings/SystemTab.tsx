import { JobsSettingsCard } from '../../stages/WorkQueue';
import { api } from '../../api';
import { useAsync } from '../../hooks';
import { Btn, Card, ErrorBox, Field, Loading, Pill, fmtBytes, useToast } from '../../ui';

export function SystemTab() {
  const { push } = useToast();
  const pf = useAsync(() => api.get<any>('/preflight'), []);
  const cache = useAsync(() => api.get<any>('/cache'), []);
  return (
    <>
      <h2 style={{ marginBottom: 16 }}>System</h2>
      <Card title="Preflight">
        {pf.loading && <Loading />}
        {pf.error && <ErrorBox error={pf.error} />}
        {pf.data && (
          <div className="form">
            <div className="row gap" style={{ marginBottom: 8, alignItems: 'center' }}>
              <strong>FFmpeg</strong>
              <Pill tone={pf.data.ffmpeg ? 'good' : 'bad'}>{pf.data.ffmpeg ? 'Found' : 'Missing'}</Pill>
              {pf.data.ffmpeg && <span className="muted small">{pf.data.ffmpegVersion}</span>}
            </div>
            <div className="row gap" style={{ marginBottom: 8, alignItems: 'center' }}>
              <strong>libass</strong>
              <Pill tone={pf.data.libass ? 'good' : 'bad'}>{pf.data.libass ? 'Found' : 'Missing'}</Pill>
            </div>
            <div className="row gap" style={{ marginBottom: 8, alignItems: 'center' }}>
              <strong>Fonts dir</strong>
              <Pill tone={pf.data.fontsDir ? 'good' : 'bad'}>{pf.data.fontsDir ? 'Found' : 'Missing'}</Pill>
              {pf.data.fontsDir && <span className="muted small">{pf.data.fontsCount} fonts</span>}
            </div>
            <div className="row gap" style={{ alignItems: 'center' }}>
              <strong>Writable root</strong>
              <Pill tone={pf.data.writableRoot ? 'good' : 'bad'}>{pf.data.writableRoot ? 'Yes' : 'No'}</Pill>
            </div>
          </div>
        )}
      </Card>

      <Card title="Cache" className="card-margin-top">
        {cache.loading && <Loading />}
        {cache.error && <ErrorBox error={cache.error} />}
        {cache.data && (
          <div className="form">
            <p className="muted small" style={{ margin: 0 }}>Rebuildable renders, mixes and previews. Removing them only costs re-render time; your projects and approved assets are never touched.</p>
            <div className="row gap" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
              <strong>Total size</strong>
              <span>{fmtBytes(cache.data.total_bytes ?? 0)}</span>
            </div>
            {(cache.data.dirs ?? []).map((d: { name: string; files: number; bytes: number }) => (
              <div key={d.name} className="row gap small muted" style={{ justifyContent: 'space-between' }}><span>{d.name}</span><span>{d.files} file{d.files === 1 ? '' : 's'} · {fmtBytes(d.bytes)}</span></div>
            ))}
            <Field label="Keep the cache under (MB)" hint="Blank means no limit. Oldest files go first; files from the last 15 minutes and anything being written are never removed, and nothing is removed while a render runs.">
              <input aria-label="Cache limit in MB" inputMode="numeric" defaultValue={cache.data.limit_bytes ? Math.round(cache.data.limit_bytes / 1048576) : ''} key={String(cache.data.limit_bytes)}
                onBlur={(e) => { const v = e.target.value.trim(); api.put('/cache/limit', { max_mb: v === '' ? null : Number(v) }).then(() => { cache.reload(); push('ok', v === '' ? 'Cache limit removed' : 'Cache limit saved'); }).catch((err) => push('error', err instanceof Error ? err.message : 'Could not save')); }} />
            </Field>
            {cache.data.busy && <p className="small muted" role="status" style={{ margin: 0 }}>A render is running, so clearing is paused.</p>}
            <Btn small kind="danger" disabled={!!cache.data.busy} onClick={() => api.post('/cache/prune', { max_bytes: 0 }).then((r: any) => { cache.reload(); push('ok', r?.skipped ? String(r.skipped) : `Freed ${fmtBytes(r?.freed_bytes ?? 0)}`); })}>Clear cache</Btn>
          </div>
        )}
      </Card>

      <JobsSettingsCard />

      <Card title="Disk" className="card-margin-top">
        {pf.data && (
          <div className="form">
            <div className="row gap" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
              <strong>Free space</strong>
              <span>{pf.data.diskFreeGb?.toFixed(1) ?? '?'} GB</span>
            </div>
            <div className="row gap" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
              <strong>Total space</strong>
              <span>{pf.data.diskTotalGb?.toFixed(1) ?? '?'} GB</span>
            </div>
          </div>
        )}
      </Card>
    </>
  );
}
