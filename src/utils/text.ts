/**
 * Texto libre que escribe un CLIENTE (nombre, ciudad, dirección) y que luego ve el administrador.
 * Se quitan `<` y `>` y los caracteres de control: aunque una pantalla olvidara escapar el texto,
 * no se puede inyectar HTML/JS en el panel (ahí está la sesión del administrador).
 */
export const cleanText = (v: unknown, max: number): string =>
  String(v ?? '')
    .replace(/[<>]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
