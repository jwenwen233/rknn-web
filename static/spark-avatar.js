/**
 * <spark-avatar> — AI 头像：四角火花（Web Component，无依赖）
 *
 * 用法:
 *   <script src="spark-avatar.js"></script>
 *   <spark-avatar state="think"></spark-avatar>
 *
 * 属性:
 *   state   idle（默认，静止）| think（慢转 + 呼吸，小星闪烁）| gen（快转 + 快速闪烁）
 *   size    边长（px），默认 28
 *
 * 主题（CSS 变量）:
 *   --avatar-bg      底色          默认 rgba(201,100,66,.12)
 *   --avatar-fg      火花颜色      默认 #c96442
 *   --avatar-radius  圆角          默认 size 的 28%
 *
 * 转动与缩放由 requestAnimationFrame 累加相位驱动，切换状态时平滑变速、不跳帧；
 * 回到 idle 后火花归位到最近的 90° 并停止逐帧计算（历史消息里的头像不耗性能）。
 */
(function () {
  if (customElements.get('spark-avatar')) return;

  const STAR = 'polygon(50% 0,61% 39%,100% 50%,61% 61%,50% 100%,39% 61%,0 50%,39% 39%)';
  const STYLE = `
    :host{display:inline-block;flex-shrink:0;--_s:28px;width:var(--_s);height:var(--_s);vertical-align:middle}
    .box{position:relative;width:100%;height:100%;border-radius:var(--avatar-radius,calc(var(--_s)*.28));background:var(--avatar-bg,rgba(201,100,66,.12));overflow:hidden}
    .sp{position:absolute;inset:21%;background:var(--avatar-fg,#c96442);clip-path:${STAR};will-change:transform}
    .sp2{position:absolute;width:18%;height:18%;right:13%;top:13%;background:var(--avatar-fg,#c96442);clip-path:${STAR};opacity:0;will-change:transform,opacity}
  `;
  const SPEC = {
    idle:  { rot: 0,   freq: 0 },
    think: { rot: 75,  freq: 0.42 },
    gen:   { rot: 190, freq: 1.0 },
  };

  class SparkAvatar extends HTMLElement {
    static get observedAttributes() { return ['state', 'size']; }

    constructor() {
      super();
      const root = this.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>${STYLE}</style><div class="box" part="box"><span class="sp"></span><span class="sp2"></span></div>`;
      this._sp = root.querySelector('.sp');
      this._sp2 = root.querySelector('.sp2');
      this._angle = 0;
      this._phase = 0;
      this._rot = 0;
      this._freq = 0;
      this._amp = 0;
      this._raf = 0;
      this._tick = this._tick.bind(this);
    }

    connectedCallback() {
      this._applySize();
      this.setAttribute('role', this.getAttribute('role') || 'img');
      this._reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      this._wake();
    }

    disconnectedCallback() {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
    }

    attributeChangedCallback(name) {
      if (name === 'size') this._applySize();
      if (name === 'state' && this.isConnected) this._wake();
    }

    get state() { return SPEC[this.getAttribute('state')] ? this.getAttribute('state') : 'idle'; }
    set state(v) { this.setAttribute('state', v); }

    _applySize() {
      const s = parseFloat(this.getAttribute('size')) || 28;
      this.style.setProperty('--_s', s + 'px');
    }

    _wake() {
      if (this._raf) return;
      this._last = performance.now();
      this._raf = requestAnimationFrame(this._tick);
    }

    _tick(t) {
      const dt = Math.min((t - this._last) / 1000, 0.05);
      this._last = t;
      const target = SPEC[this.state];
      const k = Math.min(1, dt * 3);
      const slow = this._reduced ? 0.3 : 1;
      this._rot += (target.rot * slow - this._rot) * k;
      this._freq += (target.freq - this._freq) * k;
      this._amp += ((this.state === 'idle' ? 0 : 1) - this._amp) * k;

      if (this.state === 'idle') {
        // 归位到最近的 90°（四角星旋转对称），并停在完整尺寸
        const home = Math.round(this._angle / 90) * 90;
        this._angle += (home - this._angle) * k;
      } else {
        this._angle = (this._angle + this._rot * dt) % 360;
      }
      this._phase = (this._phase + this._freq * dt) % 1;

      const wave = (1 - Math.cos(this._phase * Math.PI * 2)) / 2; // 0→1→0
      const scale = 1 - 0.22 * wave * this._amp;
      this._sp.style.transform = `rotate(${this._angle}deg) scale(${scale})`;
      const twinkle = Math.sin(((this._phase * 2) % 1) * Math.PI); // 小星频率是主星两倍
      this._sp2.style.opacity = (0.15 + 0.85 * twinkle) * this._amp;
      this._sp2.style.transform = `scale(${0.5 + 0.6 * twinkle})`;

      const settled = this.state === 'idle' && this._amp < 0.01
        && Math.abs(Math.round(this._angle / 90) * 90 - this._angle) < 0.05;
      if (settled) {
        this._sp.style.transform = `rotate(${Math.round(this._angle / 90) * 90}deg)`;
        this._sp2.style.opacity = 0;
        this._raf = 0;
        return;
      }
      this._raf = requestAnimationFrame(this._tick);
    }
  }

  customElements.define('spark-avatar', SparkAvatar);
})();
