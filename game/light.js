/* Луч — HDR light renderer.
   Every traced ray segment is drawn as a soft gaussian strip and added up in a floating-point buffer,
   so overlapping wavelengths mix back to white and spread beams really get dimmer.
   Then: bloom (light glowing in the lens of the "camera"), filmic tone mapping, gamma, grain.
   Falls back to plain canvas 2D if WebGL2 with float buffers is not available. */
(function (root) {
  const GAIN = 26, GLOW = 6, MIN_HW = 1.1;

  /* Instancing: the CPU sends one record per ray segment (or per glow); the vertex shader builds
     the soft strip around it and computes its brightness. Before this, the CPU produced 6 vertices
     × 7 floats per segment and a new array on every change.
     Segment record (9 floats): x1 y1 x2 y2 h1 h2 | packed below: w1 w2 and colour r g b → 11 floats. */
  const SI = 11, GI = 6;
  /* Wide soft strips (most of the pixels a GPU fills) go to a half-resolution buffer and are added back
     smoothly; a gaussian several pixels wide looks the same there, at a quarter of the cost.
     Thin, sharp beams stay at full resolution. */
  let segBuf = new Float32Array(SI * 4096), wideBuf = new Float32Array(SI * 1024), glowBuf = new Float32Array(GI * 2048), fillArea = 0, fillWide = 0, wideAt = 1e9;
  function pack(res) {   // returns [thin strips, wide strips, glows]; reuses the same arrays between calls
    const sb = res.sb, gb = res.gb, SEG = 14, GLW = 7;
    if (segBuf.length < res.ns * 2 * SI) segBuf = new Float32Array(res.ns * 2 * SI * 1.5 | 0);
    if (wideBuf.length < res.ns * 2 * SI) wideBuf = new Float32Array(res.ns * 2 * SI * 1.5 | 0);
    if (glowBuf.length < res.ng * GI) glowBuf = new Float32Array(res.ng * GI * 1.5 | 0);
    let n = 0, nw = 0; fillArea = 0; fillWide = 0;
    const put = (x1, y1, x2, y2, h1, h2, w1, w2, o) => {
      const a1 = Math.max(MIN_HW, h1 * 1.3), a2 = Math.max(MIN_HW, h2 * 1.3), A = Math.sqrt((x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1)) * (a1 + a2);
      const wide = Math.min(a1, a2) >= wideAt, B = wide ? wideBuf : segBuf, q = (wide ? nw++ : n++) * SI;
      if (wide) fillWide += A; else fillArea += A;
      B[q] = x1; B[q + 1] = y1; B[q + 2] = x2; B[q + 3] = y2; B[q + 4] = h1; B[q + 5] = h2;
      B[q + 6] = w1; B[q + 7] = w2; B[q + 8] = sb[o + 11]; B[q + 9] = sb[o + 12]; B[q + 10] = sb[o + 13];
    };
    for (let i = 0; i < res.ns; i++) {
      const o = i * SEG, x1 = sb[o], y1 = sb[o + 1], x2 = sb[o + 2], y2 = sb[o + 3], tf = sb[o + 6];
      if (tf > 0) {   // the ray cone passes through a focus inside this segment: two strips
        const L = Math.sqrt((x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1)), k = tf / L;
        const fx = x1 + (x2 - x1) * k, fy = y1 + (y2 - y1) * k, wf = sb[o + 7] + (sb[o + 8] - sb[o + 7]) * k;
        put(x1, y1, fx, fy, sb[o + 4], .35, sb[o + 7], wf, o); put(fx, fy, x2, y2, .35, sb[o + 5], wf, sb[o + 8], o);
      } else put(x1, y1, x2, y2, sb[o + 4], sb[o + 5], sb[o + 7], sb[o + 8], o);
    }
    for (let i = 0; i < res.ng; i++) {
      const o = i * GLW, q = i * GI, R = 5 + Math.min(gb[o + 3], 20), k = GLOW * gb[o + 2] / R;
      glowBuf[q] = gb[o]; glowBuf[q + 1] = gb[o + 1]; glowBuf[q + 2] = R; glowBuf[q + 3] = gb[o + 4] * k; glowBuf[q + 4] = gb[o + 5] * k; glowBuf[q + 5] = gb[o + 6] * k;
    }
    return [n, nw, res.ng];
  }

  const VS = `#version 300 es
  in vec4 aSeg; in vec4 aHW; in vec3 aCol; uniform vec2 uField; uniform float uGain; uniform float uMinHW; uniform float uWiden;
  out vec2 vUV; out vec3 vCol;
  void main(){
    int c = gl_VertexID==0?0: gl_VertexID==1?1: gl_VertexID==2?2: gl_VertexID==3?2: gl_VertexID==4?1:3;
    float e = float(c>>1), side = (c&1)==1 ? -1. : 1.;
    vec2 p1 = aSeg.xy, p2 = aSeg.zw, d = p2-p1; float L = length(d);
    vec2 n = L < .01 ? vec2(0.) : vec2(-d.y, d.x)/L;
    float a = max(uMinHW, mix(aHW.x, aHW.y, e)*1.3*uWiden);   // uWiden > 1: only part of the rays is in yet, each covers its neighbours' gap           // half-width of the soft strip at this end
    float w = mix(aHW.z, aHW.w, e);                              // light power at this end
    vec2 p = mix(p1, p2, e) + n*a*side;
    vUV = vec2(0., side); vCol = aCol*(uGain*w/a);              // same light spread wider = dimmer
    gl_Position = vec4(p.x/uField.x*2.-1., 1.-p.y/uField.y*2., 0., 1.); }`;
  const VS_G = `#version 300 es
  in vec3 aG; in vec3 aCol; uniform vec2 uField; out vec2 vUV; out vec3 vCol;
  void main(){
    int c = gl_VertexID==0?0: gl_VertexID==1?1: gl_VertexID==2?2: gl_VertexID==3?2: gl_VertexID==4?1:3;
    vec2 k = vec2((c&1)==1 ? 1. : -1., c>=2 ? 1. : -1.);
    vec2 p = aG.xy + k*aG.z; vUV = k; vCol = aCol;
    gl_Position = vec4(p.x/uField.x*2.-1., 1.-p.y/uField.y*2., 0., 1.); }`;
  const FS_ACC = `#version 300 es
  precision highp float; in vec2 vUV; in vec3 vCol; out vec4 o;
  void main(){ float g=exp(-dot(vUV,vUV)*2.6); o=vec4(vCol*g,1.); }`;
  const FS_COPY = `#version 300 es
  precision highp float; in vec2 vT; uniform sampler2D uTex; out vec4 o; void main(){ o=vec4(texture(uTex,vT).rgb,1.); }`;
  const VS_Q = `#version 300 es
  in vec2 aPos; out vec2 vT; void main(){ vT=aPos*.5+.5; gl_Position=vec4(aPos,0.,1.); }`;
  const FS_BLUR = `#version 300 es
  precision highp float; in vec2 vT; uniform sampler2D uTex; uniform vec2 uDir; out vec4 o;
  void main(){ vec3 c=texture(uTex,vT).rgb*.227;
    c+=(texture(uTex,vT+uDir*1.38).rgb+texture(uTex,vT-uDir*1.38).rgb)*.316;
    c+=(texture(uTex,vT+uDir*3.23).rgb+texture(uTex,vT-uDir*3.23).rgb)*.070; o=vec4(c,1.); }`;
  const FS_OUT = `#version 300 es
  precision highp float; in vec2 vT; uniform sampler2D uAcc; uniform sampler2D uB1; uniform sampler2D uB2;
  uniform vec3 uBg; uniform float uExp; uniform float uSeed; out vec4 o;
  float h(vec2 p){ return fract(sin(dot(p,vec2(12.9898,78.233))+uSeed)*43758.5453); }
  void main(){
    vec3 c=texture(uAcc,vT).rgb + texture(uB1,vT).rgb*.22 + texture(uB2,vT).rgb*.14;
    c*=uExp;
    vec3 m=1.-exp(-c);                                  // filmic-ish shoulder: highlights roll off to white
    m=mix(m, vec3(dot(m,vec3(.2126,.7152,.0722))), smoothstep(.75,1.,max(m.r,max(m.g,m.b)))*.55);  // hot cores desaturate
    vec3 col=uBg+(1.-uBg)*pow(m,vec3(1./2.2));
    col+=(h(gl_FragCoord.xy)-.5)*.035;                  // film grain
    o=vec4(col,1.); }`;

  function GLRenderer(canvas, W, H) {
    const gl = canvas.getContext('webgl2', { antialias: false, premultipliedAlpha: false, alpha: false, powerPreference: 'low-power' });
    if (!gl) return null;
    // a renderable half-float buffer: EXT_color_buffer_float (desktop, Adreno) or EXT_color_buffer_half_float (many Mali GPUs)
    const hasF = gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float');
    if (!hasF) return null;
    const prog = (vs, fs) => {
      const p = gl.createProgram();
      for (const [t, s] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) { const sh = gl.createShader(t); gl.shaderSource(sh, s); gl.compileShader(sh); if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh)); gl.attachShader(p, sh); }
      gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      const u = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);   // uniform locations looked up once
      for (let i = 0; i < n; i++) { const name = gl.getActiveUniform(p, i).name; u[name] = gl.getUniformLocation(p, name); }
      return { p, u };
    };
    const pSeg = prog(VS, FS_ACC), pGlow = prog(VS_G, FS_ACC), pBlur = prog(VS_Q, FS_BLUR), pOut = prog(VS_Q, FS_OUT), pCopy = prog(VS_Q, FS_COPY);
    const sbo = gl.createBuffer(), wbo = gl.createBuffer(), gbo = gl.createBuffer(), qbo = gl.createBuffer();
    let sboSize = 0, wboSize = 0, gboSize = 0, nW = 0;
    gl.bindBuffer(gl.ARRAY_BUFFER, qbo); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const attr = (P, name, size, stride, off) => { const l = gl.getAttribLocation(P.p, name); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, size, gl.FLOAT, false, stride, off); gl.vertexAttribDivisor(l, 1); };
    const vaoS = gl.createVertexArray(); gl.bindVertexArray(vaoS); gl.bindBuffer(gl.ARRAY_BUFFER, sbo);
    attr(pSeg, 'aSeg', 4, SI * 4, 0); attr(pSeg, 'aHW', 4, SI * 4, 16); attr(pSeg, 'aCol', 3, SI * 4, 32);
    const vaoW = gl.createVertexArray(); gl.bindVertexArray(vaoW); gl.bindBuffer(gl.ARRAY_BUFFER, wbo);
    attr(pSeg, 'aSeg', 4, SI * 4, 0); attr(pSeg, 'aHW', 4, SI * 4, 16); attr(pSeg, 'aCol', 3, SI * 4, 32);
    const vaoG = gl.createVertexArray(); gl.bindVertexArray(vaoG); gl.bindBuffer(gl.ARRAY_BUFFER, gbo);
    attr(pGlow, 'aG', 3, GI * 4, 0); attr(pGlow, 'aCol', 3, GI * 4, 12);
    const vaoQ = gl.createVertexArray(); gl.bindVertexArray(vaoQ); gl.bindBuffer(gl.ARRAY_BUFFER, qbo);
    for (const P of [pBlur, pOut, pCopy]) { const l = gl.getAttribLocation(P.p, 'aPos'); if (l >= 0) { gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 2, gl.FLOAT, false, 8, 0); } }
    gl.bindVertexArray(null);
    let fb = {}, size = [0, 0], nS = 0, nG = 0, ok = true;
    function target(w, h) {
      const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
      const f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, f); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) ok = false;
      return { t, f, w, h };
    }
    function resize() {
      const w = canvas.width, h = canvas.height; if (w === size[0] && h === size[1]) return; size = [w, h];
      for (const k in fb) { gl.deleteTexture(fb[k].t); gl.deleteFramebuffer(fb[k].f); }   // free the old buffers (GPU memory)
      const m = (v, k) => Math.max(1, v >> k);   // never a zero-sized buffer (a hidden canvas can be 0 px tall)
      wideAt = 6 / (w / W);   // a strip at least 6 buffer pixels wide on each side is "wide"
      fb = { acc: target(m(w, 0), m(h, 0)), half: target(m(w, 1), m(h, 1)), a: target(m(w, 2), m(h, 2)), b: target(m(w, 2), m(h, 2)), c: target(m(w, 4), m(h, 4)), d: target(m(w, 4), m(h, 4)) };
    }
    function blur(src, tmp, dst, w, h, r) {
      gl.useProgram(pBlur.p); gl.bindVertexArray(vaoQ); gl.viewport(0, 0, w, h);
      gl.bindFramebuffer(gl.FRAMEBUFFER, tmp.f); gl.bindTexture(gl.TEXTURE_2D, src.t); gl.uniform2f(pBlur.u.uDir, r / w, 0); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.f); gl.bindTexture(gl.TEXTURE_2D, tmp.t); gl.uniform2f(pBlur.u.uDir, 0, r / h); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    const upload = (buf, arr, n, cur) => {   // grow the GPU buffer rarely, otherwise overwrite it in place
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      if (arr.byteLength > cur) { gl.bufferData(gl.ARRAY_BUFFER, arr.byteLength, gl.DYNAMIC_DRAW); cur = arr.byteLength; }
      if (n) gl.bufferSubData(gl.ARRAY_BUFFER, 0, arr, 0, n);
      return cur;
    };
    const R = {
      set(res) { resize(); [nS, nW, nG] = pack(res); sboSize = upload(sbo, segBuf, nS * SI, sboSize); wboSize = upload(wbo, wideBuf, nW * SI, wboSize); gboSize = upload(gbo, glowBuf, nG * GI, gboSize); },
      draw(bg = [.055, .055, .05], exposure = 1, seed = 0, widen = 1) {
        resize();
        gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb.half.f); gl.viewport(0, 0, fb.half.w, fb.half.h); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
        gl.useProgram(pSeg.p); gl.uniform2f(pSeg.u.uField, W, H); gl.uniform1f(pSeg.u.uGain, GAIN); gl.uniform1f(pSeg.u.uMinHW, MIN_HW); gl.uniform1f(pSeg.u.uWiden, widen);
        if (nW) { gl.bindVertexArray(vaoW); gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, nW); }
        gl.disable(gl.BLEND);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb.acc.f); gl.viewport(0, 0, size[0], size[1]);
        gl.useProgram(pCopy.p); gl.bindVertexArray(vaoQ); gl.bindTexture(gl.TEXTURE_2D, fb.half.t); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);   // wide light, smoothly upscaled
        gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
        gl.useProgram(pSeg.p); gl.bindVertexArray(vaoS); gl.uniform2f(pSeg.u.uField, W, H); gl.uniform1f(pSeg.u.uGain, GAIN); gl.uniform1f(pSeg.u.uMinHW, MIN_HW); gl.uniform1f(pSeg.u.uWiden, widen);
        if (nS) gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, nS);
        gl.useProgram(pGlow.p); gl.bindVertexArray(vaoG); gl.uniform2f(pGlow.u.uField, W, H);
        if (nG) gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, nG);
        gl.disable(gl.BLEND);
        blur(fb.acc, fb.a, fb.b, fb.a.w, fb.a.h, 1.5); blur(fb.b, fb.a, fb.b, fb.a.w, fb.a.h, 2.5);
        blur(fb.b, fb.c, fb.d, fb.c.w, fb.c.h, 1.5); blur(fb.d, fb.c, fb.d, fb.c.w, fb.c.h, 2.5);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, size[0], size[1]);
        gl.useProgram(pOut.p); gl.bindVertexArray(vaoQ);
        [['uAcc', fb.acc], ['uB1', fb.b], ['uB2', fb.d]].forEach(([n, f], i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, f.t); gl.uniform1i(pOut.u[n], i); });
        gl.activeTexture(gl.TEXTURE0);
        gl.uniform3f(pOut.u.uBg, ...bg); gl.uniform1f(pOut.u.uExp, exposure); gl.uniform1f(pOut.u.uSeed, seed);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      },
      stats: () => ({ instances: nS + nW + nG, wide: nW, drawCalls: 3 + 1 + 8 + 1, buffers: size, fillMpx: (fillArea * (size[0] / W) ** 2 + fillWide * (size[0] / W / 2) ** 2) / 1e6, fillWasMpx: (fillArea + fillWide) * (size[0] / W) ** 2 / 1e6 }),
      kind: 'webgl2'
    };
    resize(); if (!ok) return null;   // half-float buffers not usable on this GPU → canvas fallback
    return R;
  }

  function CanvasRenderer(canvas, W, H) {   // fallback: additive lines, no HDR
    const g = canvas.getContext('2d'); let res = null;
    return {
      set(r) { res = r; },
      draw(bg = [.055, .055, .05]) {
        const s = canvas.width / W; g.setTransform(1, 0, 0, 1, 0, 0);
        g.fillStyle = `rgb(${bg.map(v => v * 255).join(',')})`; g.fillRect(0, 0, canvas.width, canvas.height);
        if (!res) return; g.setTransform(s, 0, 0, s, 0, 0); g.globalCompositeOperation = 'lighter'; g.lineCap = 'round';
        for (const q of res.segs) {
          const hw = Math.max(MIN_HW, (q.h1 + q.h2) * .8), d = GAIN * q.w1 / hw;
          g.strokeStyle = `rgba(${q.rgb.map(v => Math.min(255, v * 255)).join(',')},${Math.min(1, d * .5)})`;
          g.lineWidth = hw * 1.4; g.beginPath(); g.moveTo(q.x1, q.y1); g.lineTo(q.x2, q.y2); g.stroke();
        }
        g.globalCompositeOperation = 'source-over';
      },
      kind: 'canvas'
    };
  }
  root.LightRenderer = (canvas, W, H) => { try { return GLRenderer(canvas, W, H) || CanvasRenderer(canvas, W, H); } catch (e) { console.warn(e); return CanvasRenderer(canvas, W, H); } };
})(this);
