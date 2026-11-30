import { api } from '../../api';
import { useAsync } from '../../hooks';
import { Card, Empty, ErrorBox, Loading } from '../../ui';

export function ProvidersTab() {
  const i2v = useAsync(() => api.get<any[]>('/providers/image-to-video'), []);
  const stock = useAsync(() => api.get<any[]>('/providers'), []);
  return (
    <>
      <h2 style={{ marginBottom: 16 }}>Media Providers</h2>
      <Card title="Image-to-Video Providers">
        {i2v.loading && <Loading />}
        {i2v.error && <ErrorBox error={i2v.error} />}
        {i2v.data && i2v.data.length === 0 && !i2v.loading && (
        <Empty>
          <div style={{ textAlign: 'center' }}>No providers</div>
        </Empty>
      )}
        {i2v.data && i2v.data.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {i2v.data.map((p: any) => (
              <Card key={p.id} title={p.name} className="card-padded">
                <div className="muted small" style={{ marginBottom: 8 }}>{p.kind} · {p.id}</div>
              </Card>
            ))}
          </div>
        )}
      </Card>

      <Card title="Stock Media Providers" className="card-margin-top">
        {stock.loading && <Loading />}
        {stock.error && <ErrorBox error={stock.error} />}
        {stock.data && stock.data.length === 0 && !stock.loading && (
        <Empty>
          <div style={{ textAlign: 'center' }}>No providers</div>
        </Empty>
      )}
        {stock.data && stock.data.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {stock.data.map((p: any) => (
              <Card key={p.id} title={p.name} className="card-padded">
                <div className="muted small" style={{ marginBottom: 8 }}>{p.kind} · {p.id}</div>
              </Card>
            ))}
          </div>
        )}
      </Card>
    </>
  );
}
