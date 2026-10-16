/**
 * <orbit-logo> — 纯 CSS 绘制的交互式轨道 logo（Web Component，无依赖）
 *
 * 用法:
 *   <script src="orbit-logo.js"></script>
 *   <orbit-logo></orbit-logo>
 *
 * 属性:
 *   size          logo 边长（px），默认 96
 *   track         跟随鼠标倾斜的区域：parent（默认，父元素）| window | none | 任意 CSS 选择器
 *
 * 主题（CSS 变量，可在外部任意祖先上设置）:
 *   --orbit-ring     圆环颜色      默认 rgba(0,0,0,.18)
 *   --orbit-core     中心点颜色    默认 currentColor
 *   --orbit-accent   主卫星 / 波纹  默认 #2563eb
 *   --orbit-moon     次卫星颜色    默认 currentColor
 *
 * 交互: 鼠标移动 → 倾斜；悬停 → 平滑加速；点击 → 波纹 + 冲刺（并派发 orbit-click 事件）
 * 转动由 requestAnimationFrame 累加角度驱动，变速不会造成卫星跳位。
 */
(function () {
  if (customElements.get('orbit-logo')) return;

  const STYLE = `
    :host{display:inline-block;color:inherit;--_s:96px}
    .orb{position:relative;width:var(--_s);height:var(--_s);cursor:pointer;transition:transform .25s ease-out;-webkit-tap-highlight-color:transparent}
    .r{position:absolute;inset:0;border-radius:50%;border:1.5px solid var(--orbit-ring,rgba(0,0,0,.18));will-change:transform}
    .r2{inset:calc(var(--_s)*.1667)}
    .r3{inset:calc(var(--_s)*.3125);border-style:dashed}
    .r i{position:absolute;border-radius:50%}
    .r1 i{width:calc(var(--_s)*.104);height:calc(var(--_s)*.104);top:calc(var(--_s)*-.052);left:calc(50% - var(--_s)*.052);background:var(--orbit-accent,#2563eb)}
    .r2 i{width:calc(var(--_s)*.073);height:calc(var(--_s)*.073);top:calc(var(--_s)*-.0365);left:calc(50% - var(--_s)*.0365);background:var(--orbit-moon,currentColor)}
    .c{position:absolute;inset:calc(var(--_s)*.396);border-radius:50%;background:var(--orbit-core,currentColor);animation:br 2.2s ease-in-out infinite}
    .w{position:absolute;inset:calc(var(--_s)*.396);border-radius:50%;border:2px solid var(--orbit-accent,#2563eb);pointer-events:none;animation:rp .8s ease-out forwards}
    @keyframes br{0%,100%{transform:scale(.8)}50%{transform:scale(1)}}
    @keyframes rp{from{transform:scale(1);opacity:.9}to{transform:scale(4.5);opacity:0}}
    @media (prefers-reduced-motion:reduce){.c{animation:none}.orb{transition:none}}
  `;

  class OrbitLogo extends HTMLElement {
    static get observedAttributes() { return ['size', 'track']; }

    constructor() {
      super();
      const root = this.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>${STYLE}</style>
        <div class="orb" part="orb">
          <span class="r r3"></span><span class="r r1"><i></i></span><span class="r r2"><i></i></span><span class="c"></span>
        </div>`;
      this._orb = root.querySelector('.orb');
      const els = root.querySelectorAll('.r');
      this._rings = [
        { el: els[0], deg: 0, v: 40 },
        { el: els[1], deg: 0, v: 60 },
        { el: els[2], deg: 0, v: -90 },
      ];
      this._mul = 1;
      this._target = 1;
      this._raf = 0;
      this._tick = this._tick.bind(this);
      this._onMove = this._onMove.bind(this);
      this._onLeave = () => { this._orb.style.transform = ''; };
      this._orb.addEventListener('mouseenter', () => { this._target = 3.5; });
      this._orb.addEventListener('mouseleave', () => { this._target = 1; });
      this._orb.addEventListener('click', () => this.pulse());
    }

    connectedCallback() {
      this._applySize();
      this._bindTrack();
      this._reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      this._last = performance.now();
      if (!this._raf) this._raf = requestAnimationFrame(this._tick);
    }

    disconnectedCallback() {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
      this._unbindTrack();
    }

    attributeChangedCallback(name) {
      if (!this.isConnected) return;
      if (name === 'size') this._applySize();
      if (name === 'track') { this._unbindTrack(); this._bindTrack(); }
    }

    /** 触发一次波纹 + 加速，可从外部调用 */
    pulse() {
      this._mul = Math.max(this._mul, 6);
      const w = document.createElement('span');
      w.className = 'w';
      this._orb.appendChild(w);
      setTimeout(() => w.remove(), 800);
      this.dispatchEvent(new CustomEvent('orbit-click', { bubbles: true, composed: true }));
    }

    _applySize() {
      const s = parseFloat(this.getAttribute('size')) || 96;
      this.style.setProperty('--_s', s + 'px');
    }

    _bindTrack() {
      const t = this.getAttribute('track') || 'parent';
      if (t === 'none') return;
      const target = t === 'window' ? window
        : t === 'parent' ? (this.parentElement || window)
        : (document.querySelector(t) || window);
      this._trackEl = target;
      target.addEventListener('mousemove', this._onMove);
      (target === window ? document.documentElement : target).addEventListener('mouseleave', this._onLeave);
    }

    _unbindTrack() {
      const t = this._trackEl;
      if (!t) return;
      t.removeEventListener('mousemove', this._onMove);
      (t === window ? document.documentElement : t).removeEventListener('mouseleave', this._onLeave);
      this._trackEl = null;
      this._orb.style.transform = '';
    }

    _onMove(e) {
      if (this._reduced) return;
      // 以追踪区域（而非 logo 自身）为参照，避免 logo 倾斜后自我反馈抖动
      const b = this._trackEl === window
        ? { left: 0, top: 0, width: innerWidth, height: innerHeight }
        : this._trackEl.getBoundingClientRect();
      const clamp = (v) => Math.max(-1, Math.min(1, v));
      const cx = clamp((e.clientX - b.left - b.width / 2) / (b.width / 2));
      const cy = clamp((e.clientY - b.top - b.height / 2) / (b.height / 2));
      this._orb.style.transform =
        `perspective(300px) rotateY(${cx * 20}deg) rotateX(${-cy * 20}deg) translate(${cx * 6}px,${cy * 6}px)`;
    }

    _tick(t) {
      const dt = Math.min((t - this._last) / 1000, 0.05);
      this._last = t;
      this._mul += (this._target - this._mul) * Math.min(1, dt * 4);
      const speed = this._reduced ? 0.25 : 1;
      for (const r of this._rings) {
        r.deg = (r.deg + r.v * this._mul * speed * dt) % 360;
        r.el.style.transform = `rotate(${r.deg}deg)`;
      }
      this._raf = requestAnimationFrame(this._tick);
    }
  }

  customElements.define('orbit-logo', OrbitLogo);
})();
