// Draws SVG frames in a process of its own. The native renderer can abort on some valid drawings (a Rust panic that no
// `try` can catch), and that must end this helper, never the app. It reads nothing but the messages it is sent.
import { renderAsync } from '@resvg/resvg-js';

process.on('message', async ({ id, svg, options, pixels }) => {
  try {
    const image = await renderAsync(svg, options);
    process.send({ id, width: image.width, height: image.height, png: image.asPng(), ...(pixels ? { pixels: image.pixels } : {}) });
  } catch (error) {
    process.send({ id, error: String(error?.message ?? error).slice(0, 300) });
  }
});
process.on('disconnect', () => process.exit(0));
