import { api } from '../../api';
import { useAsync } from '../../hooks';
import { Btn, Card, Empty, ErrorBox, Loading, Pill, useToast } from '../../ui';

export function LanguagesTab() {
  const { push } = useToast();
  const locales = useAsync(() => api.get<any[]>('/locales'), []);
  return (
    <>
      <div className="row gap" style={{ marginBottom: 16, alignItems: 'center', justifyContent: 'space-between' }}>
        <h2>Languages</h2>
        <Btn onClick={() => api.post('/locales/seed').then(() => { locales.reload(); push('ok', 'Default locales seeded'); })}>Seed defaults</Btn>
      </div>
      {locales.loading && <Loading />}
      {locales.error && <ErrorBox error={locales.error} />}
      {locales.data && locales.data.length === 0 && !locales.loading && (
        <Empty>
          <div style={{ textAlign: 'center' }}>No locales<div className="row gap" style={{ justifyContent: 'center', marginTop: 8 }}><Btn onClick={() => api.post('/locales/seed').then(() => locales.reload())}>Seed defaults</Btn></div></div>
        </Empty>
      )}
      {locales.data && locales.data.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {locales.data.map((l: any) => (
            <Card key={l.id} title={l.name} className="card-padded">
              <div className="row gap" style={{ alignItems: 'center', marginBottom: 8 }}>
                <span className="muted small">{l.bcp47}</span>
                <Pill tone="neutral">{l.defaultWpm} wpm</Pill>
              </div>
              <div className="row gap" style={{ justifyContent: 'flex-end' }}>
                <Btn small kind="ghost" onClick={() => api.put(`/locales/${l.id}`, { default_wpm: l.default_wpm }).then(() => { locales.reload(); push('ok', 'Locale updated'); })}>Update</Btn>
              </div>
            </Card>
          ))}
        </div>
      )}
    </>
  );
}
