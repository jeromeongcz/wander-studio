import { api } from '../../api';
import { useAsync } from '../../hooks';
import { Btn, Card, Empty, ErrorBox, Loading, useToast } from '../../ui';

export function TemplatesTab() {
  const { push } = useToast();
  const templates = useAsync(() => api.get<any[]>('/templates'), []);
  return (
    <>
      <div className="row gap" style={{ marginBottom: 16, alignItems: 'center', justifyContent: 'space-between' }}>
        <h2>Templates</h2>
        <Btn onClick={() => api.post('/templates/seed').then(() => { templates.reload(); push('ok', 'Default templates seeded'); })}>Seed defaults</Btn>
      </div>
      {templates.loading && <Loading />}
      {templates.error && <ErrorBox error={templates.error} />}
      {templates.data && templates.data.length === 0 && !templates.loading && (
        <Empty>
          <div style={{ textAlign: 'center' }}>No templates<div className="row gap" style={{ justifyContent: 'center', marginTop: 8 }}><Btn onClick={() => api.post('/templates/seed').then(() => templates.reload())}>Seed defaults</Btn></div></div>
        </Empty>
      )}
      {templates.data && templates.data.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 12 }}>
          {templates.data.map((t: any) => (
            <Card key={t.id} title={t.name} actions={<Btn small kind="ghost" onClick={() => api.del(`/templates/${t.id}`).then(() => { templates.reload(); push('ok', 'Template deleted'); })}>Delete</Btn>} className="card-full-height">
              <div className="muted small" style={{ marginBottom: 8 }}>{t.id}</div>
            </Card>
          ))}
        </div>
      )}
    </>
  );
}
