import { useState } from 'react';
import { Btn, Field, Modal } from '../ui';

const MAX_BYTES = 600_000; // the same limit the server applies to artwork

/**
 * Paste SVG on one side, see it on the other. The preview is an <img>, where a browser runs no scripts and loads nothing external;
 * the server still checks the artwork before saving it. No AI is called.
 */
export function CustomSvgModal({ scene, disabled, onSave, onClose }: { scene: number; disabled?: boolean; onSave: (svg: string) => Promise<void>; onClose: () => void }) {
  const [svg, setSvg] = useState('');
  const [broken, setBroken] = useState('');
  const text = svg.trim();
  const tooBig = new Blob([text]).size > MAX_BYTES;
  const src = text && !tooBig ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}` : '';
  const failed = !!src && broken === src;

  return (
    <Modal title={`Custom SVG — scene ${scene}`} wide onClose={onClose}>
      <p className="muted small" style={{ marginTop: 0 }}>Paste a complete <code>&lt;svg&gt;…&lt;/svg&gt;</code>. It becomes this scene’s artwork draft for you to review and approve. Give each part you want to animate its own named group. No AI is called.</p>
      <div className="custom-svg">
        <Field label="SVG code">
          <textarea autoFocus spellCheck={false} value={svg} onChange={(e) => setSvg(e.target.value)} placeholder={'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1080 1920">…</svg>'} />
        </Field>
        <figure>
          <figcaption>Preview</figcaption>
          <div className="custom-svg-stage">
            {!text ? <span className="muted small">Your drawing appears here.</span>
              : tooBig ? <span className="small ss-warn" role="alert">That SVG is over 600 KB.</span>
                : failed ? <span className="small ss-warn" role="alert">This can’t be drawn. Check that it is complete and that the opening tag has xmlns="http://www.w3.org/2000/svg".</span>
                  : <img src={src} alt={`Preview of the pasted SVG for scene ${scene}`} onError={() => setBroken(src)} />}
          </div>
        </figure>
      </div>
      <div className="row gap" style={{ marginTop: 14, justifyContent: 'flex-end' }}>
        <Btn onClick={onClose}>Cancel</Btn>
        <Btn kind="primary" disabled={disabled || !src || failed} onClick={() => onSave(text)}>Save as artwork draft</Btn>
      </div>
    </Modal>
  );
}
