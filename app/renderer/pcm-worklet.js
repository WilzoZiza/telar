// Toca PCM float32 estéreo intercalado recebido pela porta, com buffer pequeno (baixa latência)
class PcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 48000 * 2 * 2;            // 2 s de áudio estéreo
    this.buf = new Float32Array(this.size);
    this.r = 0; this.w = 0; this.count = 0;
    this.started = false;
    this.target = 48000 * 2 * 0.04;       // começa a tocar com 40 ms
    this.max = 48000 * 2 * 0.15;          // passou de 150 ms: descarta o excesso
    this.port.onmessage = (e) => this.push(new Float32Array(e.data));
  }
  push(d) {
    for (let i = 0; i < d.length; i++) { this.buf[this.w] = d[i]; this.w = (this.w + 1) % this.size; }
    this.count = Math.min(this.size, this.count + d.length);
    if (this.count > this.max) { const drop = this.count - this.target; this.r = (this.r + drop) % this.size; this.count -= drop; }
    if (!this.started && this.count >= this.target) this.started = true;
  }
  process(_in, outputs) {
    const out = outputs[0]; const L = out[0], R = out[1] || out[0];
    const n = L.length;
    if (!this.started || this.count < n * 2) { L.fill(0); R.fill(0); if (this.count < n * 2) this.started = false; return true; }
    for (let i = 0; i < n; i++) {
      L[i] = this.buf[this.r]; R[i] = this.buf[(this.r + 1) % this.size];
      this.r = (this.r + 2) % this.size;
    }
    this.count -= n * 2;
    return true;
  }
}
registerProcessor("pcm-player", PcmPlayer);
