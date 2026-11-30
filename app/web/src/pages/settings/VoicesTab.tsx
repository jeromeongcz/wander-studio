import { api } from '../../api';
import { useAsync } from '../../hooks';
import { Btn, Card, Empty, ErrorBox, Loading, useToast } from '../../ui';

export function VoicesTab() {
  const { push } = useToast();
  const tts = useAsync(() => api.get<any[]>('/tts/providers'), []);
  return (
    <>
      <h2 style={{ marginBottom: 16 }}>TTS Voices</h2>
      {tts.loading && <Loading />}
      {tts.error && <ErrorBox error={tts.error} />}
      {tts.data && tts.data.length === 0 && !tts.loading && (
        <Empty>
          <div style={{ textAlign: 'center' }}>No providers</div>
        </Empty>
      )}
      {tts.data && tts.data.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {tts.data.map((p: any) => (
            <Card key={p.id} title={p.name} className="card-padded">
              {p.voices && p.voices.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {p.voices.map((v: any) => (
                    <div key={v.id} className="scene" style={{ padding: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div className="row gap" style={{ gap: 12, alignItems: 'center' }}>
                        <strong>{v.name}</strong>
                        <span className="muted small">{v.gender ?? ''} {v.locale ?? ''}</span>
                      </div>
                      <div className="row gap">
                        <Btn small kind="ghost" onClick={() => api.post(`/tts/test`, { provider: p.id, voice: v.id, text: 'Hello, this is a test.' }).then(() => push('ok', 'Test sent'))}>Test</Btn>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          ))}
        </div>
      )}
    </>
  );
}
