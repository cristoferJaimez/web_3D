/* HHH3D — lógica del sitio: hero 3D, visor STL, cotizador, catálogo y precios. */
(() => {
  const C = window.CONFIG;
  const $ = (s) => document.querySelector(s);
  const ACCENT = 0xc6ff3d;
  const FIL_AREA = Math.PI * 0.875 * 0.875; // sección de filamento de 1.75 mm

  const cop = (n) => "$ " + Math.round(n).toLocaleString("es-CO");
  // número con coma decimal (formato colombiano): dec(0.4) → "0,4"
  const dec = (n, d) => Number(n).toLocaleString("es-CO", d == null ? { maximumFractionDigits: 2 } : { minimumFractionDigits: d, maximumFractionDigits: d });
  // Modo taller (?taller en la dirección): costos internos, margen, TRM y tarifas.
  // El cliente solo ve precios, pesos, tiempos y medidas.
  const TALLER = new URLSearchParams(location.search).has("taller"); // #taller es la sección del menú
  document.documentElement.classList.toggle("taller", TALLER);
  // Precio para mostrar: siempre se calcula en pesos; en USD se convierte con la TRM del día
  const money = (n) => state.currency === "USD"
    ? "US$ " + dec(n / state.trm, 2)
    : cop(n);
  const roundTo = (n, step) => Math.ceil(n / step) * step;

  const state = {
    trm: C.trm.respaldo,
    trmFecha: null,
    trmFuente: "valor de respaldo",
    mat: Object.keys(C.materiales)[0],
    color: 0,
    nozzle: (C.boquillas.find((b) => b.defecto) || C.boquillas[0]).d,
    calidad: 1, // índice en C.calidades
    acabado: "uno", // uno | placas | pintado
    pintura: "basica",
    pieceColors: {}, // "placa:pieza" → color
    plateMat: {}, // placa → material, si es distinto del general (p. ej. llantas en TPU)
    plateColors: {}, // placa → color, dentro del material de esa placa
    notes: "", // observaciones del cliente para el pedido
    offPlates: new Set(), // placas que el cliente no quiere imprimir
    baseColor: 0, // color de las piezas sin pintar en multicolor
    brush: { tool: "pieza", mm: 3 }, // multicolor: pintar la pieza entera, o detalles con pincel (radio en mm)
    led: { on: false, tipo: "blanco", metros: null }, // metros null = sugerido por la pieza
    herrajes: { on: false, qty: {} }, // id → unidades por pieza
    envio: { modo: "taller", zona: "principal" }, // taller | bogota | nacional
    brim: true, // borde de adherencia
    multi: null, // varios archivos cargados juntos (para rearmar las placas)
    agrupar: false, // false = una placa por archivo
    perso: { on: false, texto: "", color: false }, // personalizar con nombre o mensaje
    presentacion: "estandar", // estandar | regalo | base | caja
    fit: "ajustar", // ajustar a la impresora | dividir en placas
    currency: "COP",
    infill: 20,
    scale: 100,
    supports: false,
    qty: 1,
    model: null, // { name, volume, area, size: Vector3 }
  };

  /* ---------------- precios ---------------- */
  // Precio actual del kg: la parte importada sigue a la TRM del día.
  function priceKg(key) {
    const m = C.materiales[key];
    if (!m.importado) return m.precio_kg;
    const ratio = state.trm / C.trm.referencia;
    return m.precio_kg * (1 + C.trm.peso_importado * (ratio - 1));
  }

  async function fetchJSON(url, ms = 6000) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch(url, { signal: ctl.signal });
      if (!r.ok) throw new Error(r.status);
      return await r.json();
    } finally {
      clearTimeout(t);
    }
  }

  // precios.json lo genera la tarea automática diaria (scripts/actualizar-precios.mjs).
  // Sus precios ya están en pesos de ese día, así que su TRM pasa a ser la referencia.
  async function loadDailyPrices() {
    try {
      const d = await fetchJSON("precios.json?v=" + new Date().toISOString().slice(0, 10), 4000);
      for (const [k, v] of Object.entries(d.materiales || {})) {
        if (C.materiales[k] && v.precio_kg) {
          C.materiales[k].precio_kg = v.precio_kg;
          C.materiales[k].fuente = v.fuente;
        }
      }
      if (d.trm && d.trm.valor) {
        C.trm.referencia = d.trm.valor;
        Object.assign(state, { trm: d.trm.valor, trmFecha: d.trm.fecha, trmFuente: d.trm.fuente });
      }
      if (d.actualizado) C.precios_revisados = d.actualizado;
    } catch (e) { /* sin precios.json (p. ej. abierto como archivo local): usar config.js */ }
  }

  async function loadTRM() {
    if (!C.trm.auto) return;
    try {
      const cached = JSON.parse(localStorage.getItem("trm") || "null");
      if (cached && Date.now() - cached.t < 6 * 3600e3) {
        Object.assign(state, { trm: cached.v, trmFecha: cached.f, trmFuente: cached.s });
        return;
      }
    } catch (e) { /* almacenamiento no disponible */ }

    const sources = [
      async () => {
        const d = await fetchJSON("https://www.datos.gov.co/resource/32sa-8pi3.json?$order=vigenciadesde%20DESC&$limit=1");
        return { v: parseFloat(d[0].valor), f: d[0].vigenciadesde.slice(0, 10), s: "TRM oficial · datos.gov.co" };
      },
      async () => {
        const d = await fetchJSON("https://open.er-api.com/v6/latest/USD");
        return { v: d.rates.COP, f: new Date(d.time_last_update_unix * 1000).toISOString().slice(0, 10), s: "open.er-api.com" };
      },
    ];
    for (const src of sources) {
      try {
        const r = await src();
        if (!r.v || !isFinite(r.v)) continue;
        Object.assign(state, { trm: r.v, trmFecha: r.f, trmFuente: r.s });
        try { localStorage.setItem("trm", JSON.stringify({ ...r, t: Date.now() })); } catch (e) {}
        return;
      } catch (e) { /* probar siguiente fuente */ }
    }
  }

  // Tarifa de luz: la de tu factura, ajustada por el tiempo que pasó desde que la anotaste
  // (no depende de precios.json)
  function energyPrice() {
    const e = C.energia;
    const years = Math.max(0, (Date.now() - new Date(e.revisada)) / (365.25 * 864e5));
    return Math.round(e.precio_kwh * (1 + (e.alza_anual || 0)) ** years);
  }
  C.energia.base_kwh = C.energia.precio_kwh;
  C.energia.precio_kwh = energyPrice();

  /* ---------------- textos del negocio ---------------- */
  function bindTexts() {
    document.querySelectorAll("[data-bind]").forEach((el) => {
      el.textContent = C.negocio[el.dataset.bind] || "";
    });
    document.title = `${C.negocio.nombre} — ${C.negocio.eslogan}`;
    $("#year").textContent = new Date().getFullYear();
    $("#c-wa").href = `https://wa.me/${C.negocio.whatsapp}`;
    $("#c-ig").href = `https://instagram.com/${C.negocio.instagram}`;
    $("#c-mail").href = `mailto:${C.negocio.email}`;
    $("#c-mail").textContent = C.negocio.email;
  }

  /* ---------------- hero: el logo HHH3D "imprimiéndose" ---------------- */
  // Mismas medidas que logo.svg (lienzo de 64, y hacia abajo)
  const LOGO = {
    letras: [
      [9, 9, 3.6, 20], [17.4, 9, 3.6, 20], [9, 17.2, 12, 3.6],
      [25.8, 9, 3.6, 20], [34.6, 9, 3.6, 20], [25.8, 17.2, 12.4, 3.6],
      [43, 9, 3.6, 20], [51.4, 9, 3.6, 20], [43, 17.2, 12, 3.6],
    ],
    boquilla: [[[20, 31.5], [44, 31.5], [37, 42], [27, 42]], [[28.6, 42], [35.4, 42], [33.2, 47.2], [30.8, 47.2]]],
    filamento: [9, 51, 23.5, 3.6],
  };

  function logoGeometry() {
    const rect = ([x, y, w, h]) => {
      const s = new THREE.Shape();
      s.moveTo(x, -y);
      s.lineTo(x + w, -y);
      s.lineTo(x + w, -y - h);
      s.lineTo(x, -y - h);
      return s;
    };
    const poly = (pts) => new THREE.Shape(pts.map(([x, y]) => new THREE.Vector2(x, -y)));
    const opts = { depth: 6, bevelEnabled: true, bevelThickness: 0.5, bevelSize: 0.35, bevelSegments: 2 };
    const dot = new THREE.Shape();
    dot.absarc(32, -49.6, 1.6, 0, Math.PI * 2);
    const parts = {
      letras: new THREE.ExtrudeGeometry(LOGO.letras.map(rect), opts),
      boquilla: new THREE.ExtrudeGeometry(LOGO.boquilla.map(poly), opts),
      filamento: new THREE.ExtrudeGeometry([rect(LOGO.filamento), dot], { ...opts, depth: 3 }),
    };
    // centrar en el origen y llevar a ~6 unidades de alto
    for (const g of Object.values(parts)) {
      g.translate(-32, 31, -3);
      g.scale(0.11, 0.11, 0.11);
    }
    parts.filamento.translate(0, 0, 0.17);

    // "3D" grande detrás del HHH, apoyado en la misma cama
    const lb = new THREE.Box3();
    Object.values(parts).forEach((g) => { g.computeBoundingBox(); lb.union(g.boundingBox); });
    parts.tresd = threeDGeometry();
    parts.tresd.computeBoundingBox();
    TRESD.dy = lb.min.y - parts.tresd.boundingBox.min.y;
    parts.tresd.translate(0, TRESD.dy, 0);
    // centrar el conjunto HHH + 3D
    const all = new THREE.Box3();
    Object.values(parts).forEach((g) => { g.computeBoundingBox(); all.union(g.boundingBox); });
    TRESD.dx = -(all.min.x + all.max.x) / 2;
    Object.values(parts).forEach((g) => g.translate(TRESD.dx, 0, 0));
    return parts;
  }

  // "3D" en bloques, mismo grosor de trazo que las H (lienzo propio de 32 × 20, y hacia arriba)
  const TRESD = { escala: 0.2, x: 4.7, z: -1.2, dy: 0, dx: 0 };
  const box2 = (x, y, w, h) => {
    const s = new THREE.Shape();
    s.moveTo(x, y);
    s.lineTo(x + w, y);
    s.lineTo(x + w, y + h);
    s.lineTo(x, y + h);
    return s;
  };
  const placeTresD = (g) => {
    g.scale(TRESD.escala, TRESD.escala, TRESD.escala);
    g.translate(TRESD.x + TRESD.dx, TRESD.dy, TRESD.z);
    return g;
  };

  function threeDGeometry() {
    const tres = [box2(0, 16.4, 12, 3.6), box2(3, 8.2, 9, 3.6), box2(0, 0, 12, 3.6), box2(8.4, 0, 3.6, 20)];
    const d = new THREE.Shape();
    d.moveTo(16, 0);
    d.lineTo(22, 0);
    d.absarc(22, 10, 10, -Math.PI / 2, Math.PI / 2, false);
    d.lineTo(16, 20);
    d.lineTo(16, 0);
    const hole = new THREE.Path();
    hole.moveTo(19.6, 3.6);
    hole.lineTo(22, 3.6);
    hole.absarc(22, 10, 6.4, -Math.PI / 2, Math.PI / 2, false);
    hole.lineTo(19.6, 16.4);
    hole.lineTo(19.6, 3.6);
    d.holes.push(hole);
    const g = new THREE.ExtrudeGeometry([...tres, d], {
      depth: 4, bevelEnabled: true, bevelThickness: 0.3, bevelSize: 0.2, bevelSegments: 1, curveSegments: 24,
    });
    g.translate(-16, 0, -2);
    g.scale(TRESD.escala, TRESD.escala, TRESD.escala);
    g.translate(TRESD.x, 0, TRESD.z);
    return g;
  }

  // Soportes bajo los brazos del "3" (los travesaños quedan en el aire)
  function threeDSupportGeometry() {
    const gap = 0.3;
    const cols = [
      [3.4, 3.6, 1, 8.2 - gap - 3.6], [5.6, 3.6, 1, 8.2 - gap - 3.6],
      [0.4, 3.6, 1, 16.4 - gap - 3.6], [1.8, 3.6, 0.9, 16.4 - gap - 3.6],
      [3.4, 11.8, 1, 16.4 - gap - 11.8], [5.6, 11.8, 1, 16.4 - gap - 11.8],
    ];
    const g = new THREE.ExtrudeGeometry(cols.map(([x, y, w, h]) => box2(x, y, w, h)), { depth: 3.4, bevelEnabled: false });
    g.translate(-16, 0, -1.7);
    return placeTresD(g);
  }

  // Soportes en columnas bajo los voladizos: patas de las H y cara inclinada de la boquilla
  function supportGeometry() {
    const ground = 54.6, lineTop = 51, nozzleTop = 31.5, gap = 0.4;
    const base = (x) => (x >= 9 && x <= 32.5 ? lineTop : ground); // sobre la línea de filamento o la cama
    const cols = [];
    for (const [x, y, , h] of LOGO.letras) {
      if (h < 10) continue; // los travesaños son puentes entre patas: no llevan soporte
      for (const cx of [x + 0.3, x + 2.1]) {
        const onNozzle = cx >= 20 && cx + 1.2 <= 44;
        const top = y + h + gap;
        cols.push([cx, top, 1.2, (onNozzle ? nozzleTop : base(cx)) - top]);
      }
    }
    for (const cx of [20.4, 22.6, 24.8, 37.6, 39.8, 42]) {
      const mid = cx + 0.6;
      const under = 31.5 + (mid < 32 ? mid - 20 : 44 - mid) * (10.5 / 7) + gap;
      cols.push([cx, under, 1.2, base(cx) - under]);
    }
    const shapes = cols.filter((c) => c[3] > 0.3).map(([x, y, w, h]) => {
      const s = new THREE.Shape();
      s.moveTo(x, -y);
      s.lineTo(x + w, -y);
      s.lineTo(x + w, -y - h);
      s.lineTo(x, -y - h);
      return s;
    });
    const g = new THREE.ExtrudeGeometry(shapes, { depth: 4.6, bevelEnabled: false });
    g.translate(-32, 31, -2.3);
    g.scale(0.11, 0.11, 0.11);
    g.translate(TRESD.dx, 0, 0);
    return g;
  }

  // Tapa de la capa actual: dibuja el relleno giroide dentro de la sección cortada
  function gyroidCap(color) {
    return new THREE.ShaderMaterial({
      uniforms: { uY: { value: 0 }, uColor: { value: new THREE.Color(color) } },
      vertexShader: `
        varying vec2 vP;
        void main() {
          vP = position.xy;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        uniform float uY;
        uniform vec3 uColor;
        varying vec2 vP;
        void main() {
          vec3 p = vec3(vP.x, uY, vP.y) * 34.0;
          float g = sin(p.x) * cos(p.y) + sin(p.y) * cos(p.z) + sin(p.z) * cos(p.x);
          float wall = 1.0 - smoothstep(0.10, 0.32, abs(g));
          gl_FragColor = vec4(mix(uColor * 0.16, uColor * 1.15, wall), 1.0);
        }`,
      stencilWrite: true,
      stencilRef: 0,
      stencilFunc: THREE.NotEqualStencilFunc,
      stencilFail: THREE.ReplaceStencilOp,
      stencilZFail: THREE.ReplaceStencilOp,
      stencilZPass: THREE.ReplaceStencilOp,
    });
  }

  /* ---------- temática del mes en la animación de portada ----------
     Se elige por la fecha; sin temática, el logo de siempre. Para probar otra (solo en localhost
     o con ?taller): ?mes=12 (y un día: &dia=25), y un error con ?error=hilos | despegue | espagueti.
     errores: probabilidad de que una vuelta salga con un error de impresión. */
  const TEMAS = {
    10: {
      nombre: "brujas", letras: 0xff7a1a, filamento: 0xff7a1a, tresd: 0x8b3dff, luz: 0xff6a00,
      color: "Naranja calabaza", imprimiendo: "IMPRIMIENDO HECHIZOS", errores: 0.4, calabazas: true, murcielagos: true,
    },
    12: {
      nombre: "navidad", letras: 0xe63946, filamento: 0x22a35a, tresd: 0x1f9d55, luz: 0x7fc8ff,
      color: "Rojo navideño", imprimiendo: "IMPRIMIENDO REGALOS", arbol: true, nieve: true, cristales: true, luces: true,
    },
  };

  // Relleno giroide para una pieza decorativa cerrada: al cortarla se ve su interior como en el logo.
  // order: turno en el stencil (cada pieza el suyo); la tapa queda en g.userData.cap
  function printedFill(g, geo, color, clip, order, size) {
    for (const [side, op] of [[THREE.BackSide, THREE.IncrementWrapStencilOp], [THREE.FrontSide, THREE.DecrementWrapStencilOp]]) {
      const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
        depthWrite: false, depthTest: false, colorWrite: false, side, clippingPlanes: clip,
        stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, stencilFail: op, stencilZFail: op, stencilZPass: op,
      }));
      m.renderOrder = order;
      g.add(m);
    }
    const cap = new THREE.Mesh(new THREE.PlaneGeometry(size, size), gyroidCap(color));
    cap.rotation.x = -Math.PI / 2;
    cap.renderOrder = order + 0.2;
    cap.onAfterRender = (rd) => rd.clearStencil();
    g.add(cap);
    g.userData.cap = cap;
  }

  // une varias geometrías en una sola (sin índices)
  function mergeGeos(list) {
    const parts = list.map((g) => (g.index ? g.toNonIndexed() : g).attributes.position.array);
    const out = new Float32Array(parts.reduce((n, a) => n + a.length, 0));
    let o = 0;
    for (const a of parts) { out.set(a, o); o += a.length; }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(out, 3));
    geo.computeVertexNormals();
    return geo;
  }

  // árbol de Navidad (tres pisos y tronco) con bolas y estrella; base en y = 0
  function xmasTree(clip, order) {
    const g = new THREE.Group();
    const tiers = [[0.85, 0.95, 0.72], [0.66, 0.85, 1.3], [0.46, 0.72, 1.85]]; // radio, alto, centro
    const geo = mergeGeos([
      new THREE.CylinderGeometry(0.15, 0.17, 0.3, 12).translate(0, 0.15, 0),
      ...tiers.map(([r, h, y]) => new THREE.ConeGeometry(r, h, 28).translate(0, y, 0)),
    ]);
    const body = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x1f8f4e, roughness: 0.6, emissive: 0x0d3d22, emissiveIntensity: 0.3, clippingPlanes: clip }));
    body.renderOrder = 10;
    g.add(body);
    const ballCols = [0xe63946, 0xffd166, 0x4cc9f0];
    for (let k = 0; k < 12; k++) {
      const [r, h, y] = tiers[k % 3], f = 0.25, a = k * 2.3;
      const ball = new THREE.Mesh(new THREE.SphereGeometry(0.075, 12, 8),
        new THREE.MeshStandardMaterial({ color: ballCols[k % 3], roughness: 0.25, metalness: 0.4, emissive: ballCols[k % 3], emissiveIntensity: 0.35, clippingPlanes: clip }));
      ball.position.set(Math.cos(a) * r * (1 - f) * 1.02, y - h / 2 + f * h, Math.sin(a) * r * (1 - f) * 1.02);
      g.add(ball);
    }
    const star = new THREE.Shape();
    for (let i = 0; i < 10; i++) {
      const rr = i % 2 ? 0.09 : 0.22, a = Math.PI / 2 + (i * Math.PI) / 5;
      star[i ? "lineTo" : "moveTo"](Math.cos(a) * rr, Math.sin(a) * rr);
    }
    const st = new THREE.Mesh(new THREE.ExtrudeGeometry(star, { depth: 0.06, bevelEnabled: false }),
      new THREE.MeshBasicMaterial({ color: 0xffd166, clippingPlanes: clip }));
    st.position.set(0, 2.38, -0.03);
    g.add(st);
    printedFill(g, geo, 0x1f8f4e, clip, order, 2.1);
    return g;
  }

  // regalo con cinta dorada; base en y = 0
  function giftBox(clip, order) {
    const g = new THREE.Group();
    const geo = new THREE.BoxGeometry(0.9, 0.72, 0.9).translate(0, 0.36, 0);
    const box = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0xe63946, roughness: 0.5, emissive: 0x5a0d14, emissiveIntensity: 0.3, clippingPlanes: clip }));
    box.renderOrder = 10;
    const gold = new THREE.MeshStandardMaterial({ color: 0xffd166, roughness: 0.3, metalness: 0.5, emissive: 0x6b4e00, emissiveIntensity: 0.4, clippingPlanes: clip });
    const r1 = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.74, 0.92), gold), r2 = new THREE.Mesh(new THREE.BoxGeometry(0.92, 0.74, 0.16), gold);
    r1.position.y = r2.position.y = 0.36;
    const bow = [-0.13, 0.13].map((x) => {
      const t = new THREE.Mesh(new THREE.TorusGeometry(0.1, 0.035, 8, 16), gold);
      t.position.set(x, 0.8, 0);
      t.rotation.y = Math.PI / 2;
      t.rotation.x = x > 0 ? 0.5 : -0.5;
      return t;
    });
    g.add(box, r1, r2, ...bow);
    printedFill(g, geo, 0xe63946, clip, order, 1.4);
    return g;
  }

  // letrero dorado con brillo para los saludos (¡Feliz Navidad!, ¡Feliz Año Nuevo!)
  function greetingSprite(text) {
    const cv = document.createElement("canvas");
    const font = "700 120px 'Space Grotesk', 'Segoe UI', sans-serif";
    const g0 = cv.getContext("2d");
    g0.font = font;
    cv.width = Math.ceil(g0.measureText(text).width) + 120;
    cv.height = 200;
    const g = cv.getContext("2d");
    g.font = font;
    g.textAlign = "center";
    g.textBaseline = "middle";
    const gr = g.createLinearGradient(0, 40, 0, 160);
    gr.addColorStop(0, "#fff4c2");
    gr.addColorStop(0.5, "#ffd166");
    gr.addColorStop(1, "#e0a400");
    g.shadowColor = "rgba(255, 200, 80, .85)";
    g.shadowBlur = 28;
    g.fillStyle = gr;
    g.fillText(text, cv.width / 2, 104);
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(cv), transparent: true, depthTest: false }));
    sp.renderOrder = 30;
    const h = 1.3;
    sp.scale.set(h * (cv.width / cv.height), h, 1);
    return sp;
  }

  // textura redonda y difusa (copos de nieve y brillo de las luces)
  function softDot() {
    const cv = document.createElement("canvas");
    cv.width = cv.height = 64;
    const g = cv.getContext("2d"), gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, "rgba(255,255,255,1)");
    gr.addColorStop(0.4, "rgba(255,255,255,.55)");
    gr.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = gr;
    g.fillRect(0, 0, 64, 64);
    return new THREE.CanvasTexture(cv);
  }

  // cristal de hielo de seis brazos con ramitas
  function crystalTexture() {
    const cv = document.createElement("canvas");
    cv.width = cv.height = 128;
    const g = cv.getContext("2d");
    g.translate(64, 64);
    g.strokeStyle = "rgba(200,235,255,.95)";
    g.lineWidth = 4;
    g.lineCap = "round";
    for (let i = 0; i < 6; i++) {
      g.rotate(Math.PI / 3);
      g.beginPath();
      g.moveTo(0, 0); g.lineTo(0, -56);
      for (const [y, l] of [[-22, 14], [-38, 11], [-50, 7]]) { g.moveTo(0, y); g.lineTo(-l, y - l); g.moveTo(0, y); g.lineTo(l, y - l); }
      g.stroke();
    }
    return new THREE.CanvasTexture(cv);
  }

  // calabaza con gajos, tallo y cara iluminada (base en y = 0); order: turno en el stencil
  function pumpkin(r, color, clip, order) {
    const g = new THREE.Group();
    const geo = new THREE.SphereGeometry(r, 48, 24);
    const p = geo.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), z = p.getZ(i);
      const k = 1 - 0.09 * (1 - Math.cos(8 * Math.atan2(z, x))) / 2; // gajos
      p.setXYZ(i, x * k, p.getY(i) * 0.78 + r * 0.78, z * k);
    }
    geo.computeVertexNormals();
    const skin = new THREE.MeshStandardMaterial({ color, roughness: 0.55, emissive: color, emissiveIntensity: 0.12, clippingPlanes: clip });
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.08, r * 0.13, r * 0.4, 10),
      new THREE.MeshStandardMaterial({ color: 0x4a7a2a, roughness: 0.8, clippingPlanes: clip }));
    stem.position.y = r * 1.62;
    stem.rotation.z = 0.25;
    // ojos y boca recortados (luz amarilla por dentro)
    const shape = (pts) => new THREE.Shape(pts.map(([a, b]) => new THREE.Vector2(a * r, b * r)));
    const face = [shape([[-0.42, 0.95], [-0.12, 0.95], [-0.27, 1.22]]), shape([[0.12, 0.95], [0.42, 0.95], [0.27, 1.22]]),
      shape([[-0.45, 0.62], [-0.3, 0.5], [-0.15, 0.6], [0, 0.48], [0.15, 0.6], [0.3, 0.5], [0.45, 0.62], [0.3, 0.42], [0, 0.36], [-0.3, 0.42]])];
    const glow = new THREE.Mesh(new THREE.ShapeGeometry(face),
      new THREE.MeshBasicMaterial({ color: 0xffd23f, side: THREE.DoubleSide, clippingPlanes: clip }));
    glow.position.z = r * 0.93;
    const body = new THREE.Mesh(geo, skin);
    body.renderOrder = 10;
    g.add(body, stem, glow);
    printedFill(g, geo, color, clip, order, r * 2.4);
    return g;
  }

  // silueta de murciélago (alas abiertas)
  function batGeometry() {
    const half = [[0, 0.18], [0.12, 0.3], [0.16, 0.12], [0.5, 0.32], [1, 0.42], [0.86, 0.12], [0.7, 0.18], [0.56, -0.02], [0.4, 0.06], [0.24, -0.12], [0, -0.22]];
    const pts = [...half, ...half.slice(1, -1).reverse().map(([x, y]) => [-x, y])];
    return new THREE.ShapeGeometry(new THREE.Shape(pts.map(([x, y]) => new THREE.Vector2(x, y))));
  }

  function initHero() {
    // ?mes= y ?error= solo sirven para probar: en la página pública manda la fecha
    const prueba = TALLER || ["localhost", "127.0.0.1"].includes(location.hostname);
    const q = new URLSearchParams(prueba ? location.search : "");
    const hoy = new Date();
    const mes = +q.get("mes") || hoy.getMonth() + 1, dia = +q.get("dia") || hoy.getDate();
    const anoNuevo = (mes === 12 && dia === 31) || (mes === 1 && dia <= 5);
    const T = TEMAS[anoNuevo ? 12 : mes] || {}; // del 1 al 5 de enero sigue la decoración navideña
    // saludo de fechas especiales encima del logo
    const saludo = mes === 12 && dia === 25 ? "¡Feliz Navidad!"
      : anoNuevo ? `¡Feliz Año Nuevo ${hoy.getFullYear() + (mes === 12 ? 1 : 0)}!` : "";
    const canvas = $("#hero-canvas");
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, stencil: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.localClippingEnabled = true;
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 200);
    camera.position.set(0, 1.2, 14);

    scene.add(new THREE.HemisphereLight(0xffffff, 0x222233, 0.8));
    const key = new THREE.DirectionalLight(0xffffff, 1.1);
    key.position.set(5, 8, 6);
    scene.add(key);
    const rim = new THREE.PointLight(T.luz || 0x7c5cff, 2.5, 30);
    rim.position.set(-6, 2, -4);
    scene.add(rim);

    const group = new THREE.Group();
    scene.add(group);
    const geos = logoGeometry();
    const box = new THREE.Box3();
    Object.values(geos).forEach((g) => { g.computeBoundingBox(); box.union(g.boundingBox); });
    const { min, max } = box;
    const w = max.x - min.x, d = max.z - min.z;
    // lo impreso va en "part": gira sobre la esquina derecha si la pieza se despega de la cama
    const pivot = new THREE.Group(), part = new THREE.Group();
    pivot.position.set(max.x, min.y, 0);
    part.position.set(-max.x, -min.y, 0);
    pivot.add(part);
    group.add(pivot);
    // el corte se define en coordenadas del logo y se pasa al mundo en cada cuadro
    const localPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), min.y);
    const plane = new THREE.Plane();

    const VIOLET = 0x7c5cff;
    const colors = { letras: T.letras || ACCENT, boquilla: 0xeceef2, filamento: T.filamento || ACCENT, tresd: T.tresd || VIOLET };
    const mats = {
      letras: new THREE.MeshStandardMaterial({ color: colors.letras, roughness: 0.4, metalness: 0.1 }),
      boquilla: new THREE.MeshStandardMaterial({ color: 0xeceef2, roughness: 0.35, metalness: 0.15 }),
      filamento: new THREE.MeshStandardMaterial({ color: colors.filamento, roughness: 0.4, metalness: 0.1, emissive: colors.filamento, emissiveIntensity: 0.25 }),
      tresd: new THREE.MeshStandardMaterial({ color: colors.tresd, roughness: 0.45, metalness: 0.1, emissive: colors.tresd, emissiveIntensity: 0.12 }),
    };
    const ghostMat = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.08 });
    const caps = [];
    Object.keys(geos).forEach((k, i) => {
      const geo = geos[k];
      // técnica de stencil: caras traseras suman, delanteras restan; donde queda ≠ 0 está el interior
      for (const [side, op] of [[THREE.BackSide, THREE.IncrementWrapStencilOp], [THREE.FrontSide, THREE.DecrementWrapStencilOp]]) {
        const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
          depthWrite: false, depthTest: false, colorWrite: false, side, clippingPlanes: [plane],
          stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc,
          stencilFail: op, stencilZFail: op, stencilZPass: op,
        }));
        m.renderOrder = i * 2 + 1;
        part.add(m);
      }
      const cap = new THREE.Mesh(new THREE.PlaneGeometry(w + 2, d + 2), gyroidCap(colors[k]));
      cap.rotation.x = -Math.PI / 2;
      cap.position.set((min.x + max.x) / 2, 0, (min.z + max.z) / 2);
      cap.renderOrder = i * 2 + 1.5;
      cap.onAfterRender = (r) => r.clearStencil();
      caps.push(cap);
      part.add(cap);

      Object.assign(mats[k], { clippingPlanes: [plane] });
      const solid = new THREE.Mesh(geo, mats[k]);
      solid.renderOrder = 10;
      part.add(solid);
      group.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo, 20), ghostMat));
    });

    const supportMat = new THREE.MeshStandardMaterial({
      color: 0x7d828c, roughness: 0.9, transparent: true, clippingPlanes: [plane],
    });
    const supports = new THREE.Mesh(supportGeometry(), supportMat);
    supports.renderOrder = 10;
    const supports3D = new THREE.Mesh(threeDSupportGeometry(), supportMat);
    supports3D.renderOrder = 10;
    part.add(supports, supports3D);
    let withSupports = true;

    // decoración del mes: piezas que se imprimen junto al "3D" (dentro de la cama) y efectos alrededor
    const decoPlane = new THREE.Plane(), printed = [];
    const placeDeco = (big, small) => {
      big.position.set(max.x - 2.4, min.y, max.z + 0.6);
      small.position.set(max.x - 0.9, min.y, max.z + 0.3);
      small.rotation.y = -0.5;
      printed.push(big, small);
      group.add(big, small);
    };
    if (T.calabazas) placeDeco(pumpkin(0.85, 0xff7a1a, [decoPlane], 8.6), pumpkin(0.5, 0xff9a3c, [decoPlane], 9));
    if (T.arbol) placeDeco(xmasTree([decoPlane], 8.6), giftBox([decoPlane], 9));
    // fuegos artificiales de año nuevo: cohetes con estela que estallan en chispas de colores
    let fw = null;
    if (anoNuevo && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const N = 1800, geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(N * 3).fill(-999), 3));
      geo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(N * 3), 3));
      const pts = new THREE.Points(geo, new THREE.PointsMaterial({ size: 0.45, map: softDot(), vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
      pts.frustumCulled = false;
      scene.add(pts);
      fw = { pts, N, i: 0, next: 0, vel: new Float32Array(N * 3), life: new Float32Array(N), max: new Float32Array(N), base: new Float32Array(N * 3), rocket: new Uint8Array(N),
        colores: [0xffd166, 0xff4d6d, 0x3ddc84, 0x4cc9f0, 0xc77dff, 0xffffff].map((c) => new THREE.Color(c)) };
    }
    const spark = (x, y, z, vx, vy, vz, life, c, rocket = 0) => {
      const k = fw.i;
      fw.i = (k + 1) % fw.N;
      fw.pts.geometry.attributes.position.setXYZ(k, x, y, z);
      fw.vel.set([vx, vy, vz], k * 3);
      fw.life[k] = fw.max[k] = life;
      fw.base.set([c.r, c.g, c.b], k * 3);
      fw.rocket[k] = rocket;
    };
    function fireworks(now, dt) {
      if (now > fw.next) { // lanza un cohete desde abajo
        fw.next = now + 0.6 + Math.random() * 0.9;
        spark(group.position.x + (Math.random() - 0.5) * 16, group.position.y - 5, -4.5,
          (Math.random() - 0.5) * 0.8, 6 + Math.random() * 1.2, 0, 0.9 + Math.random() * 0.3, new THREE.Color(0xffe8b0), 1);
      }
      const pos = fw.pts.geometry.attributes.position, col = fw.pts.geometry.attributes.color, v = fw.vel;
      const ember = new THREE.Color(0xff9f43);
      for (let k = 0; k < fw.N; k++) {
        if (fw.life[k] <= 0) continue;
        fw.life[k] -= dt;
        const x = pos.getX(k), y = pos.getY(k), z = pos.getZ(k);
        if (fw.rocket[k]) {
          spark(x, y, z, (Math.random() - 0.5) * 0.3, -0.5, 0, 0.35, ember); // estela
          if (fw.life[k] <= 0) { // estalla
            const c = fw.colores[Math.floor(Math.random() * fw.colores.length)], n = 130, sp = 3.2 + Math.random() * 1.2;
            for (let j = 0; j < n; j++) {
              const u = Math.random() * 2 - 1, a = Math.random() * Math.PI * 2, r = Math.sqrt(1 - u * u), f = sp * (0.8 + Math.random() * 0.25);
              spark(x, y, z, Math.cos(a) * r * f, u * f, Math.sin(a) * r * f, 1.3 + Math.random() * 0.6, j % 7 ? c : fw.colores[5]);
            }
          }
        } else {
          v[k * 3 + 1] -= 1.8 * dt; // gravedad
          for (let a = 0; a < 3; a++) v[k * 3 + a] *= 0.985; // el aire las frena
        }
        if (fw.life[k] <= 0) { pos.setXYZ(k, 0, -999, 0); col.setXYZ(k, 0, 0, 0); continue; }
        pos.setXYZ(k, x + v[k * 3] * dt, y + v[k * 3 + 1] * dt, z + v[k * 3 + 2] * dt);
        const f = fw.rocket[k] ? 1 : Math.pow(fw.life[k] / fw.max[k], 1.3); // se apagan al caer
        col.setXYZ(k, fw.base[k * 3] * f, fw.base[k * 3 + 1] * f, fw.base[k * 3 + 2] * f);
      }
      pos.needsUpdate = col.needsUpdate = true;
    }

    let banner = null;
    if (saludo) {
      banner = greetingSprite(saludo);
      banner.position.set((min.x + max.x) / 2, max.y + 1.9, 0);
      group.add(banner);
    }

    // nieve: copos que caen meciéndose por toda la portada
    let snow = null;
    if (T.nieve) {
      const N = 420, pos = new Float32Array(N * 3);
      for (let i = 0; i < N; i++) pos.set([(Math.random() - 0.5) * 26, Math.random() * 16 - 7, (Math.random() - 0.5) * 8 - 1], i * 3);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      snow = new THREE.Points(geo, new THREE.PointsMaterial({ size: 0.15, map: softDot(), transparent: true, opacity: 0.85, depthWrite: false }));
      snow.userData.speed = Float32Array.from({ length: N }, () => 0.35 + Math.random() * 0.5);
      scene.add(snow);
    }
    // cristales de hielo grandes que giran despacio detrás del logo
    const crystals = [];
    if (T.cristales) {
      const tex = crystalTexture();
      for (let i = 0; i < 8; i++) {
        const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, opacity: 0.32, depthWrite: false }));
        sp.userData = { x: (i / 7 - 0.5) * 20, y: (i % 3) * 2.2 - 1, s: 0.7 + (i % 4) * 0.25, spin: (i % 2 ? 1 : -1) * (0.15 + (i % 3) * 0.08) };
        crystals.push(sp);
        scene.add(sp);
      }
    }
    // guirnalda de luces navideñas colgando por detrás del logo, titilando
    const bulbs = [];
    if (T.luces) {
      const cols = [0xff4d4d, 0x3ddc84, 0xffd166, 0x4cc9f0], halo = softDot();
      const pts = [];
      for (const [x0, x1] of [[min.x - 0.6, (min.x + max.x) / 2], [(min.x + max.x) / 2, max.x + 0.6]]) {
        for (let k = 0; k <= 24; k++) {
          const f = k / 24;
          pts.push(new THREE.Vector3(x0 + (x1 - x0) * f, max.y + 0.5 - Math.sin(f * Math.PI) * 1.1, min.z - 0.6));
        }
      }
      group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: 0x1d4d2e })));
      pts.forEach((p, i) => {
        if (i % 2) return;
        const c = cols[(i / 2) % cols.length];
        const b = new THREE.Mesh(new THREE.SphereGeometry(0.075, 10, 8), new THREE.MeshBasicMaterial({ color: c }));
        const h = new THREE.Sprite(new THREE.SpriteMaterial({ map: halo, color: c, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
        b.position.copy(p).y -= 0.06;
        h.position.copy(b.position);
        h.scale.setScalar(0.55);
        b.userData = { halo: h, c: new THREE.Color(c), k: i };
        bulbs.push(b);
        group.add(b, h);
      });
    }
    const bats = [];
    if (T.murcielagos) {
      const bg = batGeometry(), bm = new THREE.MeshBasicMaterial({ color: 0x3a2266, side: THREE.DoubleSide, transparent: true, opacity: 0.9 });
      for (let i = 0; i < 5; i++) {
        const b = new THREE.Mesh(bg, bm);
        b.userData = { off: i / 5, size: 0.28 + (i % 3) * 0.1, alt: 1.6 + (i % 2) * 1.2, speed: 0.05 + (i % 3) * 0.015 };
        bats.push(b);
        scene.add(b);
      }
    }
    const overhangY = (31 - 42) * 0.11; // primera capa con voladizo (base de la boquilla del logo)

    // capa que se está imprimiendo: una franja de luz del ancho del logo
    const glow = new THREE.Mesh(
      new THREE.PlaneGeometry(w + 1.2, d + 1.2),
      new THREE.MeshBasicMaterial({ color: ACCENT, transparent: true, opacity: 0.1, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    glow.rotation.x = -Math.PI / 2;
    glow.position.set((min.x + max.x) / 2, 0, (min.z + max.z) / 2);
    glow.renderOrder = 20;
    const nozzle = new THREE.Group();
    const cone = new THREE.Mesh(new THREE.ConeGeometry(0.22, 0.55, 24), new THREE.MeshStandardMaterial({ color: 0xd8dbe0, roughness: 0.3, metalness: 0.5 }));
    cone.rotation.x = Math.PI;
    const block = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.45, 0.7), new THREE.MeshStandardMaterial({ color: 0x2a2d35, roughness: 0.6 }));
    block.position.y = 0.48;
    nozzle.add(cone, block);
    nozzle.renderOrder = 20;
    glow.material.color.set(colors.filamento);
    group.add(glow, nozzle);

    const grid = new THREE.GridHelper(14, 28, 0x2a2e38, 0x161920);
    grid.position.y = min.y - 0.05;
    group.add(grid);

    function resize() {
      const cw = canvas.clientWidth, ch = canvas.clientHeight;
      renderer.setSize(cw, ch, false);
      camera.aspect = cw / ch;
      camera.updateProjectionMatrix();
      // escritorio: logo en el espacio libre a la derecha del texto, por encima de la barra de estado
      // móvil: arriba y centrado
      const unitsPerPx = (2 * camera.position.z * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / ch;
      const wide = camera.aspect > 1.1;
      if (wide) {
        group.scale.setScalar(0.66);
        group.position.set(Math.min(380, cw * 0.3) * unitsPerPx, 0.8, 0);
      } else {
        // móvil: el lienzo puede ser más alto que la pantalla; ubicar el logo a ~210 px del borde superior
        group.scale.setScalar((Math.min(cw * 0.86, 460) * unitsPerPx) / w); // en tablet no crece de más
        group.position.set(0, (ch / 2 - 210) * unitsPerPx + camera.position.y, 0);
      }
    }
    addEventListener("resize", resize);
    resize();

    let mx = 0, my = 0;
    addEventListener("pointermove", (e) => {
      mx = e.clientX / innerWidth - 0.5;
      my = e.clientY / innerHeight - 0.5;
    });

    /* ---- simulación de la impresión (panel tipo pantalla de la impresora) ---- */
    const mat = C.materiales.PLA || Object.values(C.materiales)[0];
    const sim = {
      noz: mat.temp_boquilla || 220, bed: mat.temp_cama || 65,
      grams: 96.4, minutes: 214, capa: 0.2, infill: 15,
    };
    sim.layers = Math.round(((max.y - min.y) / 0.11) / sim.capa);
    const supGrams = 8.6, supMinutes = 22;
    const totals = () => {
      const g = sim.grams + (withSupports ? supGrams : 0);
      return { g, m: g / mat.densidad / FIL_AREA, min: sim.minutes + (withSupports ? supMinutes : 0) };
    };
    const hud = {};
    ["dot", "state", "machine", "noz", "noz-t", "bed", "bed-t", "mat", "g", "m", "layer", "layers", "speed", "fan", "eta", "bar", "progress"]
      .forEach((id) => { hud[id] = $("#hud-" + id); });
    hud.machine.textContent = C.maquina.nombre.toUpperCase();
    hud["noz-t"].textContent = `/ ${sim.noz} °C`;
    hud["bed-t"].textContent = `/ ${sim.bed} °C`;
    hud.mat.textContent = mat.nombre;
    if (T.color) $("#hud-color").textContent = T.color;
    hud.layers.textContent = `/ ${sim.layers}`;
    const foot = document.querySelector(".hud-foot span:last-child");
    const supBtn = $("#hud-sup");
    const footText = () => `Ø 0,4 mm · capa ${dec(sim.capa)} mm · giroide ${sim.infill} % · ${withSupports ? "con" : "sin"} soportes`;
    const renderSupBtn = () => {
      supBtn.textContent = withSupports ? "Soportes: activados" : "Soportes: desactivados";
      supBtn.classList.toggle("on", withSupports);
      supBtn.setAttribute("aria-pressed", withSupports);
      foot.textContent = footText();
      supports.visible = withSupports;
      supports3D.visible = withSupports;
      lastPhase = ""; // refrescar el estado
    };
    supBtn.onclick = () => { withSupports = !withSupports; renderSupBtn(); };

    const HEAT = 2.5, PRINT = 12, DONE = 2.5, CYCLE = HEAT + PRINT + DONE;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

    /* ---- errores de impresión: de vez en cuando una vuelta sale mal (y se explica cómo se evita) ---- */
    const ERRORES = {
      hilos: { at: 0.2, label: "⚠ HILOS ENTRE PIEZAS", fin: "TERMINADO · CON HILOS", tip: "Esto lo evitamos secando el filamento y ajustando la retracción 😉" },
      despegue: { at: 0.4, label: "⚠ SE DESPEGÓ DE LA CAMA", fin: "✖ IMPRESIÓN FALLIDA", tip: "Esto lo evitamos limpiando la cama y calibrando la primera capa 😉" },
      espagueti: { at: 0.45, label: "⚠ ESPAGUETI", fin: "✖ IMPRESIÓN FALLIDA", tip: "Esto lo evitamos vigilando cada impresión 😉" },
    };
    const forced = ERRORES[q.get("error")] ? q.get("error") : null;
    const filMat = new THREE.LineBasicMaterial({ color: colors.filamento, transparent: true, opacity: 0.95 });
    // hilos: tramos colgantes entre partes del logo + uno pegado a la boquilla
    const MAXH = 80, SEG = 8;
    const strings = new THREE.LineSegments(new THREE.BufferGeometry(), filMat);
    strings.geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(MAXH * SEG * 6), 3));
    strings.frustumCulled = false;
    const tail = new THREE.Line(new THREE.BufferGeometry(), filMat);
    tail.geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(6), 3));
    tail.frustumCulled = false;
    // espagueti: una hebra continua (tramos de cilindro) que se enrosca y cae sobre la pieza
    const MAXE = 1400;
    const beadGeo = new THREE.CylinderGeometry(0.035, 0.035, 1, 5, 1, true);
    beadGeo.translate(0, 0.5, 0); // cada tramo va desde el punto anterior hacia el nuevo
    const beads = new THREE.InstancedMesh(beadGeo,
      new THREE.MeshStandardMaterial({ color: colors.filamento, roughness: 0.5, emissive: colors.filamento, emissiveIntensity: 0.2 }), MAXE);
    beads.frustumCulled = false;
    group.add(strings, tail, beads);
    const err = { key: null, cycle: -1, n: 0, stopY: null, t0: 0, last: 0, anchor: null };
    function newCycle(n) {
      err.cycle = n;
      const keys = Object.keys(ERRORES);
      err.key = forced || (!reduce && n > 0 && Math.random() < (T.errores || 0.25) ? keys[Math.floor(Math.random() * keys.length)] : null);
      err.n = 0;
      err.stopY = null;
      err.anchor = null;
      strings.geometry.setDrawRange(0, 0);
      tail.visible = false;
      beads.count = 0;
      err.prev = null;
      pivot.rotation.z = 0;
      pivot.position.x = max.x;
    }
    const dummy = new THREE.Object3D(), UP = new THREE.Vector3(0, 1, 0);
    // aplica el error de esta vuelta; devuelve la altura hasta donde llega la pieza
    function runError(ms, p, y, phase, tipX, tipZ) {
      const E = err.key && ERRORES[err.key];
      if (!E || phase === "heat" || p < E.at) return y;
      const now = ms / 1000;
      if (err.stopY == null) { err.stopY = y; err.t0 = now; }
      const te = now - err.t0;
      if (err.key === "hilos") {
        // cada ~0,1 s queda un hilo nuevo entre dos puntos de la capa actual
        if (phase === "print" && now - err.last > 0.12 && err.n < MAXH) {
          err.last = now;
          const a = [min.x + Math.random() * w, y, min.z + Math.random() * d];
          const b = [a[0] + (Math.random() - 0.5) * 3, y - Math.random() * 0.4, min.z + Math.random() * d];
          const pos = strings.geometry.attributes.position;
          for (let k = 0; k < SEG; k++) {
            for (const [j, f] of [[0, k / SEG], [1, (k + 1) / SEG]]) {
              const sag = Math.sin(f * Math.PI) * 0.35;
              pos.setXYZ((err.n * SEG + k) * 2 + j, a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f - sag, a[2] + (b[2] - a[2]) * f);
            }
          }
          pos.needsUpdate = true;
          err.n++;
          strings.geometry.setDrawRange(0, err.n * SEG * 2);
          err.anchor = b;
        }
        tail.visible = phase === "print" && !!err.anchor;
        if (tail.visible) {
          const tp = tail.geometry.attributes.position;
          tp.setXYZ(0, tipX, y + 0.03, tipZ);
          tp.setXYZ(1, ...err.anchor);
          tp.needsUpdate = true;
        }
        return y;
      }
      if (err.key === "despegue") {
        // la esquina izquierda se levanta y la boquilla arrastra la pieza
        pivot.rotation.z = -Math.min(0.12, te * 0.25);
        pivot.position.x = max.x + Math.min(1, te * 0.5);
        return err.stopY;
      }
      // espagueti: la pieza deja de crecer y el filamento sale al aire y cae encima
      if (phase === "print" && err.n < MAXE) {
        for (let k = 0; k < 3 && err.n < MAXE; k++) {
          // rizos alrededor de la boquilla, apilándose cada vez más alto
          const a = now * 11 + k * 0.7, pile = Math.min(1.1, te * 0.12);
          const pt = new THREE.Vector3(tipX + Math.cos(a) * 0.28 + (Math.random() - 0.5) * 0.1,
            err.stopY + 0.05 + pile * (0.5 + 0.5 * Math.sin(a * 0.37)), tipZ + Math.sin(a * 1.3) * 0.28);
          // del punto anterior al nuevo en tramos cortos y torcidos: queda una hebra enredada
          const steps = err.prev ? Math.min(12, Math.ceil(pt.distanceTo(err.prev) / 0.25)) : 0;
          for (let j = 1; j <= steps && err.n < MAXE; j++) {
            const q = err.prev.clone().lerp(pt, 1 / (steps - j + 1));
            if (j < steps) q.add(new THREE.Vector3((Math.random() - 0.5) * 0.25, (Math.random() - 0.5) * 0.12, (Math.random() - 0.5) * 0.25));
            const dir = q.clone().sub(err.prev), len = dir.length();
            dummy.position.copy(err.prev);
            dummy.quaternion.setFromUnitVectors(UP, dir.normalize());
            dummy.scale.set(1, len, 1);
            dummy.updateMatrix();
            beads.setMatrixAt(err.n++, dummy.matrix);
            err.prev = q;
          }
          err.prev = pt;
        }
        beads.count = err.n;
        beads.instanceMatrix.needsUpdate = true;
      }
      return err.stopY;
    }
    let lastHud = 0, lastPhase = "";
    renderSupBtn();

    function updateHud(t, phase, p, heat, shown) {
      const jitter = Math.sin(t * 3.7) * 0.4 + Math.sin(t * 9.1) * 0.3;
      let noz, bed, speed = 0, fan = 0;
      if (phase === "heat") {
        noz = 25 + (sim.noz - 25) * heat;
        bed = 25 + (sim.bed - 25) * Math.min(1, heat * 1.15);
      } else if (phase === "print") {
        noz = sim.noz + jitter;
        bed = sim.bed + jitter * 0.3;
        speed = Math.round(200 + Math.sin(t * 2.3) * 60 + Math.sin(t * 7) * 25);
        fan = p * sim.layers < 3 ? 0 : 100;
      } else {
        const c = Math.min(1, (t - HEAT - PRINT) / DONE);
        noz = sim.noz - (sim.noz - 160) * c;
        bed = sim.bed - 8 * c;
      }
      hud.noz.textContent = Math.round(noz) + "°";
      hud.bed.textContent = Math.round(bed) + "°";
      hud.speed.textContent = speed;
      hud.fan.textContent = fan + "%";
      const tot = totals();
      hud.g.textContent = dec(tot.g * p, 1) + " g";
      hud.m.textContent = dec(tot.m * p, 2) + " m";
      hud.layer.textContent = String(Math.round(p * sim.layers)).padStart(3, "0");
      const left = Math.round(tot.min * (1 - p));
      let eta = `${left} min`;
      if (left >= 60) eta = `${Math.floor(left / 60)}h ${String(left % 60).padStart(2, "0")}m`;
      if (phase === "done") eta = "listo";
      hud.eta.textContent = eta;
      // sin soportes, al llegar a los voladizos la impresión falla (como en la vida real)
      if (phase === "print" && !withSupports && localPlane.constant > overhangY) phase = "warn";
      if (shown) phase = shown;
      hud.bar.style.width = (p * 100).toFixed(1) + "%";
      hud.progress.textContent = Math.round(p * 100) + "%";
      if (phase + err.key !== lastPhase) {
        lastPhase = phase + err.key;
        const E = ERRORES[err.key] || {};
        const label = { heat: "CALENTANDO", print: T.imprimiendo || "IMPRIMIENDO", done: "TERMINADO", warn: "⚠ VOLADIZO SIN SOPORTE", err: E.label, fail: E.fin }[phase];
        const cls = { heat: "", print: "printing", done: "done", warn: "warn", err: "warn", fail: "warn" }[phase];
        hud.state.textContent = label;
        hud.state.className = "hud-state " + cls;
        hud.dot.className = "hud-dot " + cls;
        foot.textContent = shown ? E.tip : footText();
      }
    }

    function tick(ms) {
      const t = reduce ? HEAT + PRINT + 0.1 : (ms / 1000) % CYCLE;
      const n = reduce ? 0 : Math.floor(ms / 1000 / CYCLE);
      if (n !== err.cycle) newCycle(n);
      const phase = t < HEAT ? "heat" : t < HEAT + PRINT ? "print" : "done";
      const p = phase === "heat" ? 0 : Math.min(1, (t - HEAT) / PRINT);
      const y = min.y + (max.y - min.y) * p;
      const tipX = (min.x + max.x) / 2 + Math.sin(ms / 1000 * 7) * (w / 2), tipZ = (min.z + max.z) / 2 + Math.cos(ms / 1000 * 3.1) * (d / 2);

      group.rotation.y = Math.sin(ms / 1000 * 0.45) * 0.55 - 0.25 + mx * 0.5;
      group.rotation.x = 0.12 + my * 0.15;
      // con error, la pieza puede dejar de crecer (yp) aunque la boquilla siga subiendo
      const yp = runError(ms, p, y, phase, tipX, tipZ);
      group.updateMatrixWorld();
      localPlane.constant = yp + 0.001;
      plane.copy(localPlane).applyMatrix4(part.matrixWorld);
      decoPlane.copy(localPlane).applyMatrix4(group.matrixWorld);
      for (const pk of printed) {
        const cap = pk.userData.cap;
        cap.position.y = yp - min.y;
        cap.material.uniforms.uY.value = yp;
        cap.visible = phase === "print";
      }

      for (const cap of caps) {
        cap.position.y = yp;
        cap.material.uniforms.uY.value = yp;
        cap.visible = phase === "print";
      }
      glow.position.y = y + 0.01;
      glow.visible = phase === "print";
      nozzle.position.set(tipX, y + 0.3, tipZ);
      if (phase === "heat") nozzle.position.set(max.x + 0.6, min.y + 1.2, 0);
      nozzle.visible = phase !== "done";
      // al terminar se retiran los soportes
      supportMat.opacity = phase === "done" ? Math.max(0, 1 - (t - HEAT - PRINT) / 1.2) : 1;

      // el saludo flota suave; en celular va debajo de la cama (arriba lo tapa el menú)
      if (banner) banner.position.y = (camera.aspect > 1.1 ? max.y + 1.9 : min.y - 1.4) + Math.sin(ms / 1000 * 1.5) * 0.12;

      // nieve, cristales, luces y fuegos artificiales
      const dt = Math.min(0.05, (ms - (tick.last || ms)) / 1000);
      tick.last = ms;
      if (fw) fireworks(ms / 1000, dt);
      if (snow) {
        const pos = snow.geometry.attributes.position, sp = snow.userData.speed;
        for (let i = 0; i < pos.count; i++) {
          let y = pos.getY(i) - sp[i] * dt;
          if (y < -7) y = 9;
          pos.setY(i, y);
          pos.setX(i, pos.getX(i) + Math.sin(ms / 1000 * 0.8 + i) * 0.004);
        }
        pos.needsUpdate = true;
      }
      for (const c of crystals) {
        const u = c.userData;
        c.position.set(group.position.x + u.x + Math.sin(ms / 1000 * 0.2 + u.y) * 0.5, group.position.y + u.y + 1 + Math.sin(ms / 1000 * 0.3 + u.x) * 0.4, -5);
        c.scale.setScalar(u.s);
        c.material.rotation = (ms / 1000) * u.spin;
      }
      for (const b of bulbs) {
        // cada foco prende y apaga a su ritmo; en grupos para que la guirnalda "corra"
        const on = 0.25 + 0.75 * (Math.sin(ms / 1000 * 3 - b.userData.k * 0.45) > -0.2 ? 1 : 0);
        b.material.color.copy(b.userData.c).multiplyScalar(on);
        b.userData.halo.material.opacity = on * 0.9;
      }

      // murciélagos cruzando por detrás del logo, aleteando
      for (const b of bats) {
        const u = (ms / 1000 * b.userData.speed + b.userData.off) % 1;
        b.position.set(group.position.x + (u - 0.5) * 22, group.position.y + b.userData.alt + Math.sin(u * 25) * 0.4, -4);
        const sz = b.userData.size;
        b.scale.set(sz, sz * (0.35 + 0.65 * Math.abs(Math.sin(ms / 1000 * 9 + b.userData.off * 7))), sz);
      }

      if (ms - lastHud > 90) {
        lastHud = ms;
        const E = err.key && err.stopY != null ? (phase === "done" ? "fail" : "err") : null;
        updateHud(t, phase, p, Math.min(1, t / HEAT), E);
      }
      renderer.render(scene, camera);
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }

  /* ---------------- visor STL ---------------- */
  const viewer = {};
  function initViewer() {
    const el = $("#viewer");
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.localClippingEnabled = true;
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, 1, 1, 20000);
    camera.position.set(200, 160, 200);
    const controls = new THREE.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    // quieto por defecto (girar marea); el visitante lo activa con el botón "Girar"
    let spin = false;
    try { spin = localStorage.getItem("girar") === "1"; } catch (e) { /* sin almacenamiento: quieto */ }
    controls.autoRotate = spin;
    controls.autoRotateSpeed = 0.8;
    const spinBtn = $("#spin-btn");
    const paintSpin = () => {
      spinBtn.classList.toggle("on", controls.autoRotate);
      spinBtn.setAttribute("aria-pressed", controls.autoRotate);
      spinBtn.textContent = controls.autoRotate ? "⏸ Detener giro" : "⟳ Girar";
    };
    spinBtn.onclick = () => {
      controls.autoRotate = !controls.autoRotate;
      try { localStorage.setItem("girar", controls.autoRotate ? "1" : "0"); } catch (e) { /* sin almacenamiento */ }
      paintSpin();
    };
    paintSpin();

    // luz moderada para que los colores del filamento se vean fieles (gris ≠ blanco)
    scene.add(new THREE.HemisphereLight(0xffffff, 0x404050, 0.7));
    scene.add(new THREE.AmbientLight(0xffffff, 0.12));
    const d1 = new THREE.DirectionalLight(0xffffff, 0.75);
    d1.position.set(1, 2, 1.5);
    scene.add(d1);
    const d2 = new THREE.DirectionalLight(0x7c5cff, 0.5);
    d2.position.set(-2, 1, -1);
    scene.add(d2);

    const printer = buildPrinter();
    scene.add(printer.group);
    // ver u ocultar la impresora (la cama y el área de impresión se quedan)
    const machineBtn = $("#machine-btn");
    try { printer.machine.visible = localStorage.getItem("maquina") !== "0"; } catch (e) { /* sin almacenamiento: visible */ }
    const paintMachine = () => {
      machineBtn.textContent = printer.machine.visible ? "▣ Ocultar máquina" : "▣ Ver máquina";
      machineBtn.setAttribute("aria-pressed", !printer.machine.visible);
    };
    machineBtn.onclick = () => {
      printer.machine.visible = !printer.machine.visible;
      try { localStorage.setItem("maquina", printer.machine.visible ? "1" : "0"); } catch (e) { /* sin almacenamiento */ }
      paintMachine();
    };
    paintMachine();

    const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5, metalness: 0.05 });
    // soportes sugeridos: naranja translúcido, como en el laminador
    const supportMat = new THREE.MeshStandardMaterial({ color: 0xff9f43, roughness: 0.8, transparent: true, opacity: 0.55, depthWrite: false });
    Object.assign(viewer, { el, renderer, scene, camera, controls, material, supportMat, printer, mesh: null });
    fitCamera();

    function resize() {
      const w = el.clientWidth;
      // el visor es cuadrado, salvo en monitores grandes donde su alto se limita a la pantalla
      const h = el.clientHeight || w;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
    new ResizeObserver(resize).observe(el);
    resize();

    (function loop() {
      controls.update();
      renderer.render(scene, camera);
      requestAnimationFrame(loop);
    })();
  }

  // Impresora simplificada (bed slinger tipo A1): base, cama, torre Z, pórtico X,
  // cabezal y el volumen de impresión marcado.
  function buildPrinter() {
    const [bx, by, bz] = C.maquina.volumen_mm;
    const group = new THREE.Group();
    const body = new THREE.MeshStandardMaterial({ color: 0x8f949c, roughness: 0.75, metalness: 0.1 });
    const dark = new THREE.MeshStandardMaterial({ color: 0x24272e, roughness: 0.7, metalness: 0.3 });
    // la máquina (base, torre y cabezal) se puede ocultar; la cama y el volumen quedan siempre
    const machine = new THREE.Group();
    group.add(machine);
    const box = (w, h, d, mat, x, y, z, parent = machine) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
      m.position.set(x, y, z);
      parent.add(m);
      return m;
    };

    const towerX = -(bx / 2 + 40);
    box(bx + 110, 36, 140, body, -25, -40, 0);           // base
    box(30, by + 120, 16, dark, 0, -26, 0).rotation.x = Math.PI / 2; // riel Y
    box(bx + 8, 5, by + 8, dark, 0, -2.5, 0, group);      // cama PEI
    box(34, bz + 90, 44, body, towerX, (bz + 90) / 2 - 58, 0); // torre Z
    const gantry = new THREE.Group();
    const beam = new THREE.Mesh(new THREE.BoxGeometry(bx + 60, 16, 20), body);
    beam.position.x = -25;
    const head = new THREE.Mesh(new THREE.BoxGeometry(42, 58, 48), body);
    head.position.set(0, 4, 26);
    const nozzle = new THREE.Mesh(new THREE.ConeGeometry(4, 10, 16), dark);
    nozzle.rotation.x = Math.PI;
    nozzle.position.set(0, -30, 26);
    gantry.add(beam, head, nozzle);
    machine.add(gantry);

    const grid = new THREE.GridHelper(bx, bx / 16, 0x4a505e, 0x2d313b);
    grid.position.y = 0.2;
    group.add(grid);

    const volume = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(bx, bz, by)),
      new THREE.LineBasicMaterial({ color: ACCENT, transparent: true, opacity: 0.35 })
    );
    volume.position.y = bz / 2;
    group.add(volume);

    return {
      group,
      machine,
      setHeight: (h) => { gantry.position.y = Math.min(h, bz) + 36; },
    };
  }

  // Escala máxima (%) para que la pieza quepa entera en el volumen de impresión
  function maxScale() {
    const [bx, by, bz] = C.maquina.volumen_mm;
    const sz = state.model.size;
    const fit = Math.min(bx / sz.x, by / sz.z, bz / sz.y) * 100;
    return Math.max(1, Math.min(300, Math.floor(fit)));
  }

  const nozzle = () => C.boquillas.find((b) => b.d === state.nozzle);
  const layerHeight = () => nozzle().capas[state.calidad];

  // Volumen y área a partir de los triángulos (mm³ y mm²)
  function analyze(geo, start = 0, count = geo.attributes.position.count / 3) {
    const p = geo.attributes.position.array;
    let vol = 0, area = 0, minY = Infinity, maxY = -Infinity;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = start * 9, end = (start + count) * 9; i < end; i += 9) {
      minY = Math.min(minY, p[i + 1], p[i + 4], p[i + 7]);
      maxY = Math.max(maxY, p[i + 1], p[i + 4], p[i + 7]);
      minX = Math.min(minX, p[i], p[i + 3], p[i + 6]);
      maxX = Math.max(maxX, p[i], p[i + 3], p[i + 6]);
      minZ = Math.min(minZ, p[i + 2], p[i + 5], p[i + 8]);
      maxZ = Math.max(maxZ, p[i + 2], p[i + 5], p[i + 8]);
      const ax = p[i], ay = p[i + 1], az = p[i + 2];
      const bx = p[i + 3], by = p[i + 4], bz = p[i + 5];
      const cx = p[i + 6], cy = p[i + 7], cz = p[i + 8];
      vol += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
      const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
      area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    }
    const sup = supportEstimate(p, start * 9, (start + count) * 9, vol < 0 ? -1 : 1, minX, minY, minZ, maxX - minX, maxZ - minZ);
    // base: rectángulo [x0, z0, x1, z1] de las caras apoyadas en la cama (ahí va el borde de adherencia)
    let base = null;
    for (let i = start * 9, end = (start + count) * 9; i < end; i += 9) {
      if (Math.max(p[i + 1], p[i + 4], p[i + 7]) - minY > 0.3) continue;
      const xs = [p[i], p[i + 3], p[i + 6]], zs = [p[i + 2], p[i + 5], p[i + 8]];
      if (!base) base = [Infinity, Infinity, -Infinity, -Infinity];
      base = [Math.min(base[0], ...xs), Math.min(base[1], ...zs), Math.max(base[2], ...xs), Math.max(base[3], ...zs)];
    }
    const prof = perfilCapas(p, start * 9, (start + count) * 9, vol < 0 ? -1 : 1, minY, maxY);
    // medidas en mm: ancho (X), fondo (Z) y alto (Y)
    return { volume: Math.abs(vol), area, minY, maxY, minX, minZ, dims: [maxX - minX, maxZ - minZ, maxY - minY], ...sup, base, prof };
  }

  // Laminado simulado: corta la pieza en franjas finas de altura y en cada una mide el largo del
  // contorno (por donde van las paredes) y el área de la sección (lo que se rellena).
  // Con eso se simula cualquier altura de capa y escala sin volver a cortar la malla.
  function perfilCapas(p, i0, i1, sign, minY, maxY) {
    const H = maxY - minY, n = Math.max(1, Math.min(4000, Math.ceil(H / 0.05))), dy = H / n || 1;
    const per = new Float32Array(n), area = new Float32Array(n), isl = new Float32Array(n);
    const cuelga = new Float32Array(n); // contorno en voladizo: Bambu imprime esas paredes mucho más lento
    // islas por capa (cada una es un salto con retracción): se cuentan en ~250 franjas uniendo los tramos
    // que comparten punta; el punto donde el plano corta una arista sale igual en los dos triángulos vecinos
    const paso = Math.max(1, Math.ceil(n / 250)), nodos = new Map(), uniones = new Map();
    const nodo = (k, x, z) => {
      let m = nodos.get(k);
      if (!m) nodos.set(k, (m = new Map()));
      const key = x + "," + z;
      let id = m.get(key);
      if (id === undefined) { id = m.size; m.set(key, id); }
      return id;
    };
    for (let i = i0; i < i1; i += 9) {
      // vértices ordenados por altura
      let a = i, b = i + 3, c = i + 6;
      if (p[a + 1] > p[b + 1]) [a, b] = [b, a];
      if (p[b + 1] > p[c + 1]) [b, c] = [c, b];
      if (p[a + 1] > p[b + 1]) [a, b] = [b, a];
      const ya = p[a + 1], yb = p[b + 1], yc = p[c + 1];
      if (yc - ya < 1e-9) continue;
      // normal hacia afuera en el plano: orienta cada tramo para sumar el área con signo
      const ux = p[i + 3] - p[i], uy = p[i + 4] - p[i + 1], uz = p[i + 5] - p[i + 2];
      const vx = p[i + 6] - p[i], vy = p[i + 7] - p[i + 1], vz = p[i + 8] - p[i + 2];
      const nx = sign * (uy * vz - uz * vy), nz = sign * (ux * vy - uy * vx);
      const nyv = sign * (uz * vx - ux * vz), voladizo = nyv < -0.45 * Math.hypot(nx, nyv, nz); // cara inclinada hacia abajo
      const k0 = Math.max(0, Math.ceil((ya - minY) / dy - 0.5)), k1 = Math.min(n - 1, Math.floor((yc - minY) / dy - 0.5));
      for (let k = k0; k <= k1; k++) {
        const y = minY + (k + 0.5) * dy;
        const t = (y - ya) / (yc - ya);
        const x1 = p[a] + (p[c] - p[a]) * t, z1 = p[a + 2] + (p[c + 2] - p[a + 2]) * t;
        let x2, z2;
        if (y < yb) { const s = (y - ya) / (yb - ya || 1); x2 = p[a] + (p[b] - p[a]) * s; z2 = p[a + 2] + (p[b + 2] - p[a + 2]) * s; }
        else { const s = (y - yb) / (yc - yb || 1); x2 = p[b] + (p[c] - p[b]) * s; z2 = p[b + 2] + (p[c + 2] - p[b + 2]) * s; }
        const tramo = Math.hypot(x2 - x1, z2 - z1);
        per[k] += tramo;
        if (voladizo) cuelga[k] += tramo;
        const o = (x2 - x1) * -nz + (z2 - z1) * nx >= 0 ? 1 : -1; // el interior queda a la izquierda
        area[k] += (o * (x1 * z2 - x2 * z1)) / 2;
        if (k % paso === 0) {
          let u = uniones.get(k);
          if (!u) uniones.set(k, (u = []));
          u.push(nodo(k, x1, z1), nodo(k, x2, z2));
        }
      }
    }
    for (let k = 0; k < n; k++) area[k] = Math.abs(area[k]);
    // cuenta las islas de cada franja muestreada (unión de tramos) y las reparte a las vecinas
    for (const [k, u] of uniones) {
      const padre = new Int32Array(nodos.get(k).size).map((_, i) => i);
      const raiz = (i) => { while (padre[i] !== i) i = padre[i] = padre[padre[i]]; return i; };
      let grupos = padre.length;
      for (let j = 0; j < u.length; j += 2) {
        const a = raiz(u[j]), b = raiz(u[j + 1]);
        if (a !== b) { padre[a] = b; grupos--; }
      }
      for (let q = k; q < Math.min(n, k + paso); q++) isl[q] = grupos;
    }
    return { dy, per, area, isl, cuelga };
  }

  // Soportes según la forma: como el laminador, toma las caras que miran hacia abajo con
  // menos de C.soportes.angulo° de inclinación y mide el aire que hay debajo de cada una
  // (hasta la cama o hasta la parte de la pieza que tenga abajo).
  // Devuelve supVol (mm³ de espacio a rellenar con soporte), supArea (mm² de caras sostenidas)
  // y supCols: columnas [x, z, piso, techo] cada ~2,5 mm para dibujarlas en el visor.
  function supportEstimate(p, i0, i1, sign, minX, minY, minZ, dx, dz) {
    const lim = -Math.cos((C.soportes.angulo * Math.PI) / 180);
    const c = Math.max(0.5, Math.max(dx, dz) / 150); // celdas de ~1/150 del ancho
    const D = Math.ceil(dz / c) + 1;
    const tops = new Map(); // celda → alturas de las caras que miran hacia arriba
    let supVol = 0, supArea = 0;
    const G = 2.5, cols = new Map(); // columnas para el visor: una por celda de 2,5 mm y techo
    // reparte puntos sobre el triángulo (con el área proyectada que representa cada uno)
    const sample = (i, fn) => {
      const ax = p[i], ay = p[i + 1], az = p[i + 2];
      const ux = p[i + 3] - ax, uy = p[i + 4] - ay, uz = p[i + 5] - az;
      const vx = p[i + 6] - ax, vy = p[i + 7] - ay, vz = p[i + 8] - az;
      const k = Math.min(30, Math.max(1, Math.ceil(Math.max(Math.abs(ux), Math.abs(uz), Math.abs(vx), Math.abs(vz)) / c)));
      const w = Math.abs(ux * vz - uz * vx) / 2 / ((k * (k + 1)) / 2);
      for (let a = 0; a < k; a++)
        for (let b = 0; b < k - a; b++) {
          const s = (a + 1 / 3) / k, t = (b + 1 / 3) / k;
          const cell = Math.floor((ax + s * ux + t * vx - minX) / c) * D + Math.floor((az + s * uz + t * vz - minZ) / c);
          fn(cell, ay + s * uy + t * vy, w, ax + s * ux + t * vx, az + s * uz + t * vz);
        }
    };
    // inclinación de cada triángulo (normal hacia afuera, en Y)
    const ny = (i) => {
      const ux = p[i + 3] - p[i], uy = p[i + 4] - p[i + 1], uz = p[i + 5] - p[i + 2];
      const vx = p[i + 6] - p[i], vy = p[i + 7] - p[i + 1], vz = p[i + 8] - p[i + 2];
      const nx = uy * vz - uz * vy, nyv = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      return (sign * nyv) / (Math.hypot(nx, nyv, nz) || 1);
    };
    for (let i = i0; i < i1; i += 9) {
      if (ny(i) <= 0.05) continue;
      sample(i, (cell, y) => {
        const l = tops.get(cell);
        if (l) l.push(y); else tops.set(cell, [y]);
      });
    }
    for (let i = i0; i < i1; i += 9) {
      if (ny(i) >= lim) continue;
      sample(i, (cell, y, w, x, z) => {
        if (y - minY < 0.3) return; // apoyada en la cama
        let piso = minY;
        for (const t of tops.get(cell) || []) if (t < y - 0.1 && t > piso) piso = t;
        supVol += w * (y - piso);
        supArea += w;
        const gx = Math.floor((x - minX) / G), gz = Math.floor((z - minZ) / G), key = `${gx},${gz},${Math.round(y / 2)}`;
        const col = cols.get(key);
        if (!col) cols.set(key, [minX + (gx + 0.5) * G, minZ + (gz + 0.5) * G, piso, y]);
        else { col[2] = Math.min(col[2], piso); col[3] = Math.max(col[3], y); }
      });
    }
    return { supVol, supArea, supCols: Float32Array.from([...cols.values()].flat()) };
  }

  // "8,9 × 5,2 × 12 cm" a partir de [ancho, fondo, alto] en mm
  const cm = (v) => (v / 10).toLocaleString("es-CO", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const fmtDims = (d) => `${d.map(cm).join(" × ")} cm`;

  /* ---------------- división en placas ---------------- */
  // Columnas verticales sobre el modelo: en cada una se guardan los tramos [y0, y1]
  // con material. Así se mide el volumen de cualquier placa sin cortar la malla.
  const GRID = 100;
  function buildColumns(geo, size) {
    const p = geo.attributes.position.array;
    const x0 = -size.x / 2, z0 = -size.z / 2;
    const cw = size.x / GRID || 1, cd = size.z / GRID || 1;
    const jx = 0.0137 * cw, jz = 0.0291 * cd; // evita centros justo sobre aristas
    const hits = Array.from({ length: GRID * GRID }, () => []);
    const n = p.length / 9, cen = new Float32Array(n * 3), ar = new Float32Array(n);

    for (let t = 0, i = 0; t < n; t++, i += 9) {
      const ax = p[i], ay = p[i + 1], az = p[i + 2];
      const bx = p[i + 3], by = p[i + 4], bz = p[i + 5];
      const qx = p[i + 6], qy = p[i + 7], qz = p[i + 8];
      cen[t * 3] = (ax + bx + qx) / 3;
      cen[t * 3 + 1] = (ay + by + qy) / 3;
      cen[t * 3 + 2] = (az + bz + qz) / 3;
      const ux = bx - ax, uy = by - ay, uz = bz - az, vx = qx - ax, vy = qy - ay, vz = qz - az;
      ar[t] = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;

      const d = ux * vz - vx * uz;
      if (Math.abs(d) < 1e-12) continue;
      const i0 = Math.max(0, Math.ceil((Math.min(ax, bx, qx) - x0 - jx) / cw - 0.5));
      const i1 = Math.min(GRID - 1, Math.floor((Math.max(ax, bx, qx) - x0 - jx) / cw - 0.5));
      const k0 = Math.max(0, Math.ceil((Math.min(az, bz, qz) - z0 - jz) / cd - 0.5));
      const k1 = Math.min(GRID - 1, Math.floor((Math.max(az, bz, qz) - z0 - jz) / cd - 0.5));
      for (let ii = i0; ii <= i1; ii++) {
        const px = x0 + (ii + 0.5) * cw + jx - ax;
        for (let kk = k0; kk <= k1; kk++) {
          const pz = z0 + (kk + 0.5) * cd + jz - az;
          const u = (px * vz - vx * pz) / d;
          const v = (ux * pz - px * uz) / d;
          if (u < 0 || v < 0 || u + v > 1) continue;
          hits[ii * GRID + kk].push(ay + u * uy + v * vy);
        }
      }
    }
    for (const h of hits) {
      h.sort((a, b) => a - b);
      if (h.length % 2) h.pop();
    }
    return { cols: hits, x0, z0, cw, cd, cen, ar };
  }

  // "Dividir en placas" con un archivo de varias piezas: si cada pieza cabe sola,
  // se reparten ENTERAS en las placas necesarias (sin cortes ni ensamble).
  function packedParts(s) {
    const m = state.model;
    if (m.multi || state.fit !== "dividir" || !m.pieces || m.pieces.length < 2) return null;
    const [bx, by, bz] = C.maquina.volumen_mm;
    const sz = m.size;
    if (sz.x * s <= bx && sz.z * s <= by && sz.y * s <= bz) return null; // cabe todo junto
    if (m.pieces.some((pc) => pc.dims[0] * s > bx || pc.dims[1] * s > by || pc.dims[2] * s > bz)) return null; // alguna hay que cortarla
    m.packCache = m.packCache || {};
    if (m.packCache[s]) return m.packCache[s];

    // acomodar en filas por cama (medidas ya escaladas), con 6 mm entre piezas
    const gap = 6;
    const order = m.pieces.map((pc, j) => j).sort((a, c) => m.pieces[c].dims[1] - m.pieces[a].dims[1]);
    const plates = [];
    const place = (pl, j) => {
      const w = m.pieces[j].dims[0] * s, d = m.pieces[j].dims[1] * s;
      for (const row of pl.rows) {
        if (row.x + w <= bx && d <= row.h) { pl.items.push({ j, x: row.x, z: row.z }); row.x += w + gap; return true; }
      }
      const last = pl.rows[pl.rows.length - 1];
      const z = last ? last.z + last.h + gap : 0;
      if (z + d > by) return false;
      pl.rows.push({ z, h: d, x: w + gap });
      pl.items.push({ j, x: 0, z });
      return true;
    };
    for (const j of order) {
      if (!plates.some((pl) => place(pl, j))) {
        const pl = { rows: [], items: [] };
        plates.push(pl);
        place(pl, j);
      }
    }
    if (plates.length < 2) return null;

    // una malla por placa (en unidades del modelo) con sus piezas
    const src = m.geo.attributes.position.array;
    const parts = plates.map((pl, i) => {
      const total = pl.items.reduce((n, it) => n + m.pieces[it.j].count * 9, 0);
      const out = new Float32Array(total);
      const srcFace = new Int32Array(total / 9);
      const pieces = [];
      let o = 0;
      for (const { j, x, z } of pl.items) {
        const pc = m.pieces[j];
        const dx = x / s - pc.minX, dz = z / s - pc.minZ, dy = -pc.minY;
        for (let t = 0; t < pc.count; t++) srcFace[o / 9 + t] = pc.start + t;
        pieces.push({ name: pc.name, start: o / 9, count: pc.count });
        for (let k = pc.start * 9, end = (pc.start + pc.count) * 9; k < end; k += 3) {
          out[o++] = src[k] + dx;
          out[o++] = src[k + 1] + dy;
          out[o++] = src[k + 2] + dz;
        }
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(out, 3));
      const pg = prepareGeometry(geo, false, pieces);
      Object.assign(pg.geo.userData, { paintRoot: m.geo, srcFace });
      return {
        vol: pg.volume, area: pg.area, minY: 0, h: pg.size.y, geo: pg.geo, label: i + 1, pieces: pg.pieces, supCols: pg.supCols,
        b: { x0: -pg.size.x / 2, x1: pg.size.x / 2, y0: 0, y1: pg.size.y, z0: -pg.size.z / 2, z1: pg.size.z / 2 },
      };
    });
    parts.packed = true;
    return (m.packCache[s] = parts);
  }

  // Cuántas placas hacen falta en cada eje [x, alto, fondo]
  function splitCounts(s) {
    if (state.fit === "ajustar") return [1, 1, 1];
    const [bx, by, bz] = C.maquina.volumen_mm;
    const sz = state.model.size;
    const n = (len, max) => Math.max(1, Math.ceil(len / max - 1e-6));
    return [n(sz.x * s, bx), n(sz.y * s, bz), n(sz.z * s, by)];
  }

  // Volumen, superficie y altura de cada placa (en unidades del modelo, sin escalar)
  function computeParts(nx, ny, nz) {
    const m = state.model, sz = m.size;
    if (m.multi) {
      return m.plates.map((pl) => ({
        vol: pl.volume, area: pl.area, minY: 0, h: pl.size.y, geo: pl.geo, label: pl.id, pieces: pl.pieces, supCols: pl.supCols,
        b: { x0: -pl.size.x / 2, x1: pl.size.x / 2, y0: 0, y1: pl.size.y, z0: -pl.size.z / 2, z1: pl.size.z / 2 },
      }));
    }
    const key = `${nx},${ny},${nz}`;
    if (m.partsCache[key]) return m.partsCache[key];
    if (nx * ny * nz === 1) {
      return (m.partsCache[key] = [{ vol: m.volume, area: m.area, minY: 0, h: sz.y, pieces: m.pieces,
        b: { x0: -sz.x / 2, x1: sz.x / 2, y0: 0, y1: sz.y, z0: -sz.z / 2, z1: sz.z / 2 } }]);
    }

    const A = m.columns;
    const px = sz.x / nx, py = sz.y / ny, pz = sz.z / nz;
    const clamp = (v, n) => Math.max(0, Math.min(n - 1, Math.floor(v)));
    const idx = (ix, iy, iz) => (iy * nx + ix) * nz + iz;
    const parts = [];
    for (let iy = 0; iy < ny; iy++)
      for (let ix = 0; ix < nx; ix++)
        for (let iz = 0; iz < nz; iz++)
          parts.push({ vol: 0, area: 0, minY: Infinity, maxY: -Infinity, b: {
            x0: A.x0 + ix * px, x1: A.x0 + (ix + 1) * px, y0: iy * py, y1: (iy + 1) * py,
            z0: A.z0 + iz * pz, z1: A.z0 + (iz + 1) * pz } });

    const cell = A.cw * A.cd;
    let colTotal = 0;
    // tramos de una columna repartidos entre las placas en altura
    const spread = (col, fn) => {
      for (let j = 0; j < col.length; j += 2) {
        const y0 = col[j], y1 = col[j + 1];
        for (let iy = clamp(y0 / py, ny); iy <= clamp(y1 / py, ny); iy++) {
          const lo = Math.max(y0, iy * py), hi = Math.min(y1, (iy + 1) * py);
          if (hi > lo) fn(iy, lo, hi);
        }
      }
    };

    for (let ci = 0; ci < GRID; ci++) {
      const ix = clamp((ci + 0.5) * A.cw / px, nx);
      for (let ck = 0; ck < GRID; ck++) {
        const col = A.cols[ci * GRID + ck];
        if (!col.length) continue;
        const iz = clamp((ck + 0.5) * A.cd / pz, nz);
        spread(col, (iy, lo, hi) => {
          const part = parts[idx(ix, iy, iz)];
          part.vol += (hi - lo) * cell;
          part.minY = Math.min(part.minY, lo);
          part.maxY = Math.max(part.maxY, hi);
          colTotal += (hi - lo) * cell;
        });
        // caras de corte horizontales
        for (let b = 1; b < ny; b++) {
          const yc = b * py;
          for (let j = 0; j < col.length; j += 2) {
            if (col[j] < yc && yc < col[j + 1]) {
              parts[idx(ix, b - 1, iz)].area += cell;
              parts[idx(ix, b, iz)].area += cell;
            }
          }
        }
      }
    }
    // caras de corte verticales (en X y en Z)
    for (let b = 1; b < nx; b++) {
      const ci = clamp((b * px) / A.cw, GRID);
      for (let ck = 0; ck < GRID; ck++) {
        const iz = clamp((ck + 0.5) * A.cd / pz, nz);
        spread(A.cols[ci * GRID + ck], (iy, lo, hi) => {
          parts[idx(b - 1, iy, iz)].area += (hi - lo) * A.cd;
          parts[idx(b, iy, iz)].area += (hi - lo) * A.cd;
        });
      }
    }
    for (let b = 1; b < nz; b++) {
      const ck = clamp((b * pz) / A.cd, GRID);
      for (let ci = 0; ci < GRID; ci++) {
        const ix = clamp((ci + 0.5) * A.cw / px, nx);
        spread(A.cols[ci * GRID + ck], (iy, lo, hi) => {
          parts[idx(ix, iy, b - 1)].area += (hi - lo) * A.cw;
          parts[idx(ix, iy, b)].area += (hi - lo) * A.cw;
        });
      }
    }
    // superficie del modelo: cada triángulo va a la placa de su centroide
    for (let t = 0; t < A.ar.length; t++) {
      const ix = clamp((A.cen[t * 3] - A.x0) / px, nx);
      const iy = clamp(A.cen[t * 3 + 1] / py, ny);
      const iz = clamp((A.cen[t * 3 + 2] - A.z0) / pz, nz);
      parts[idx(ix, iy, iz)].area += A.ar[t];
    }

    // corregir el error de la rejilla con el volumen exacto y descartar placas vacías
    const k = colTotal > 0 ? m.volume / colTotal : 1;
    const result = parts
      .filter((p) => p.vol > colTotal * 0.002)
      .map((p) => ({ vol: p.vol * k, area: p.area, minY: p.minY, h: p.maxY - p.minY, b: p.b,
        // soportes de la pieza entera repartidos según el volumen de cada placa
        supVol: (m.supVol * p.vol * k) / m.volume, supArea: (m.supArea * p.vol * k) / m.volume }));
    return (m.partsCache[key] = result);
  }

  // Centra la malla sobre la cama (Y hacia arriba) y mide volumen, área y tamaño
  // (también de cada pieza, si el archivo trae varias)
  function prepareGeometry(geo, zUp, pieces) {
    if (geo.index) geo = geo.toNonIndexed();
    if (zUp) geo.rotateX(-Math.PI / 2); // STL y 3MF vienen con Z hacia arriba
    geo.computeVertexNormals();
    geo.computeBoundingBox();
    const bb = geo.boundingBox;
    const center = new THREE.Vector3();
    bb.getCenter(center);
    geo.translate(-center.x, -bb.min.y, -center.z);
    geo.computeBoundingBox();
    const size = new THREE.Vector3();
    geo.boundingBox.getSize(size);
    const total = geo.attributes.position.count / 3;
    const list = (pieces && pieces.length ? pieces : [{ name: "", start: 0, count: total }])
      .map((pc) => ({ ...pc, ...analyze(geo, pc.start, pc.count) }));
    geo.clearGroups();
    if (list.length > 1) list.forEach((pc, j) => geo.addGroup(pc.start * 3, pc.count * 3, j));
    return { geo, size, pieces: list, ...analyze(geo) };
  }

  function setModel(model) {
    if (viewer.mesh) {
      viewer.scene.remove(viewer.mesh);
      viewer.mesh.geometry.dispose();
    }
    const n = model.multi ? 1 : model.pieces.length;
    viewer.mesh = new THREE.Mesh(model.geo, n > 1 ? model.pieces.map(() => viewer.material.clone()) : viewer.material);
    viewer.scene.add(viewer.mesh);
    viewer.viewKey = null;
    state.model = model;
    state.pieceColors = {};
    resetPlates();
    state.offPlates = new Set();
    state.led.metros = null;
    const dz = state.designPend;
    state.designPend = null;
    if (dz) applyDesign(model, dz);
    const sv = (model.multi ? model.plates.flatMap((pl) => pl.pieces) : model.pieces).reduce((a, pc) => a + soporteDe(pc, pc.minY, 1), 0);
    state.supports = sv > 800; // más de ~1 g de soporte
    $("#supports").checked = state.supports;

    $("#dropzone").style.display = "none";
    $("#reset-btn").hidden = false;
    $("#file-name").textContent = model.name;

    // Si cabe, se limita el tamaño a la impresora; si no, se divide en placas a tamaño real
    state.scale = 100;
    setFit(model.multi || maxScale() >= 100 ? "ajustar" : "dividir");
    renderPackChips();
  }

  function showModel(geo, name, zUp = true, pieces) {
    const m = prepareGeometry(geo, zUp, pieces);
    setModel({ name, ...m, columns: buildColumns(m.geo, m.size), partsCache: {} });
  }

  // Archivo que ya viene repartido en placas (proyecto de Bambu Studio): cada placa se cotiza aparte
  function showPlates(list, name, auto) {
    const plates = list.map(({ id, geo, pieces }) => ({ id, ...prepareGeometry(geo, true, pieces) }));
    const size = new THREE.Vector3();
    plates.forEach((pl) => size.max(pl.size));
    const total = (k) => plates.reduce((a, pl) => a + pl[k], 0);
    setModel({ name, multi: true, auto, plates, size, geo: plates[0].geo, volume: total("volume"), area: total("area"), partsCache: {} });
  }

  function setFit(mode) {
    state.fit = mode;
    const slider = $("#scale");
    slider.max = mode === "ajustar" ? maxScale() : 300;
    slider.min = Math.min(10, +slider.max);
    $("#fit-chips").hidden = maxScale() >= 300 || state.model.multi;
    $("#fit-chips").replaceChildren(
      chip(`Ajustar a la ${C.maquina.nombre}`, mode === "ajustar", () => setFit("ajustar")),
      chip("Dividir en placas", mode === "dividir", () => setFit("dividir"))
    );
    setScale(Math.min(state.scale, +slider.max));
    fitCamera();
  }

  function setScale(v) {
    state.scale = v;
    $("#scale").value = v;
    $("#scale-out").textContent = v + "%";
    if (state.led.on) renderLed();
    update();
  }

  function fitCamera() {
    const [bx, by, bz] = C.maquina.volumen_mm;
    if (viewer.layout) {
      const { w, d } = viewer.layout;
      const half = Math.max(w, d) / 2;
      const dist = (half / Math.tan(THREE.MathUtils.degToRad(viewer.camera.fov / 2))) * 1.25;
      viewer.camera.position.set(dist * 0.55, dist * 0.55, dist * 0.75);
      viewer.controls.target.set(0, bz * 0.3, 0);
      return;
    }
    const s = state.scale / 100;
    const h = state.model ? state.model.size.y * s : 0;
    const r = state.model ? Math.max(state.model.size.x, state.model.size.y, state.model.size.z) * s : 0;
    // pieza grande: se ve la impresora completa; pieza pequeña: la cámara se acerca para que
    // se lean sus medidas (con la rueda del mouse se puede alejar)
    const small = r && r < Math.max(bx, by) * 0.35;
    const dist = small ? Math.max(r * 6, 150) : Math.max(bx, by) * 2.5;
    viewer.camera.position.set(dist * 0.62, dist * 0.42 + (small ? h * 0.4 : 0), dist * 0.68);
    viewer.controls.target.set(0, small ? h * 0.45 : Math.max(h / 2, bz * 0.38), 0);
  }

  // sub: segunda línea más pequeña (p. ej. las medidas)
  function textSprite(text, height = 30, sub = "") {
    const font = "600 64px 'JetBrains Mono', monospace", subFont = "500 46px 'JetBrains Mono', monospace";
    const cv = document.createElement("canvas");
    const probe = cv.getContext("2d");
    probe.font = font;
    let w = probe.measureText(text).width;
    probe.font = subFont;
    if (sub) w = Math.max(w, probe.measureText(sub).width);
    cv.width = Math.max(512, Math.ceil(w) + 80);
    cv.height = sub ? 196 : 128;
    const g = cv.getContext("2d");
    g.fillStyle = "rgba(8,9,12,.85)";
    g.beginPath();
    g.roundRect(4, 4, cv.width - 8, cv.height - 8, 28);
    g.fill();
    g.fillStyle = "#c6ff3d";
    g.font = font;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(text, cv.width / 2, 68);
    if (sub) {
      g.fillStyle = "#e6e8ee";
      g.font = subFont;
      g.fillText(sub, cv.width / 2, 142);
    }
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(cv), depthTest: false }));
    sp.scale.set(height * (cv.width / 128), height * (cv.height / 128), 1);
    return sp;
  }

  // Cotas en cm (ancho, fondo y alto) alrededor de la pieza
  function renderDims(size, s) {
    if (viewer.dimGroup) {
      viewer.scene.remove(viewer.dimGroup);
      viewer.dimGroup.traverse((o) => {
        if (o.material) { if (o.material.map) o.material.map.dispose(); o.material.dispose(); }
        if (o.geometry) o.geometry.dispose();
      });
      viewer.dimGroup = null;
    }
    if (!size) return;
    const w = size.x * s, d = size.z * s, h = size.y * s;
    const big = Math.max(w, d, h);
    const off = Math.max(4, big * 0.06);   // separación de la cota respecto a la pieza
    const tick = off * 0.5;
    const label = Math.min(26, Math.max(3, big * 0.11));
    const g = new THREE.Group();
    const pts = [];
    const seg = (a, b) => pts.push(...a, ...b);
    const x0 = -w / 2, x1 = w / 2, z0 = -d / 2, z1 = d / 2;
    // ancho: borde delantero sobre la cama
    seg([x0, 0, z1 + off], [x1, 0, z1 + off]);
    seg([x0, 0, z1 + off - tick], [x0, 0, z1 + off + tick]);
    seg([x1, 0, z1 + off - tick], [x1, 0, z1 + off + tick]);
    // fondo: borde derecho sobre la cama
    seg([x1 + off, 0, z0], [x1 + off, 0, z1]);
    seg([x1 + off - tick, 0, z0], [x1 + off + tick, 0, z0]);
    seg([x1 + off - tick, 0, z1], [x1 + off + tick, 0, z1]);
    // alto: esquina delantera derecha
    seg([x1 + off, 0, z1 + off], [x1 + off, h, z1 + off]);
    seg([x1 + off - tick, h, z1 + off], [x1 + off + tick, h, z1 + off]);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    g.add(new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: ACCENT, depthTest: false, transparent: true, opacity: 0.9 })));
    const put = (text, x, y, z) => {
      const sp = textSprite(text, label);
      sp.position.set(x, y, z);
      g.add(sp);
    };
    put(`${cm(w)} cm`, 0, label * 0.6, z1 + off + label * 0.6);
    put(`${cm(d)} cm`, x1 + off + label * 1.8, label * 0.6, 0);
    put(`${cm(h)} cm`, x1 + off, h + label * 0.9, z1 + off);
    g.renderOrder = 30;
    viewer.scene.add(g);
    viewer.dimGroup = g;
  }

  // Dibuja la pieza en la impresora, o cada placa sobre su propia cama si se dividió
  function renderView(parts, s) {
    const key = parts.length + "|" + s + "|" + state.fit + "|" + !!parts.packed;
    if (viewer.viewKey === key) return;
    viewer.viewKey = key;

    if (viewer.partsGroup) {
      viewer.scene.remove(viewer.partsGroup);
      viewer.partsGroup.traverse((o) => {
        if (o.material) [].concat(o.material).forEach((mt) => { if (mt.map) mt.map.dispose(); mt.dispose(); });
        if (o.geometry && !o.userData.shared) o.geometry.dispose();
      });
      viewer.partsGroup = null;
    }
    viewer.partMats = [];
    viewer.layout = null;
    const wasFocused = viewer.focus != null;
    viewer.focus = null;
    viewer.plateViews = [];

    const split = parts.length > 1;
    viewer.mesh.visible = !split;
    viewer.printer.group.visible = !split;
    renderDims(split ? null : state.model.size, s);
    if (!split) {
      viewer.mesh.scale.setScalar(s);
      if (viewer.mesh.userData.sup !== state.model.supCols) {
        viewer.mesh.clear();
        viewer.mesh.add(supportMesh(state.model.supCols, viewer.supportMat));
        viewer.mesh.userData.sup = state.model.supCols;
      }
      viewer.mesh.children.forEach((c) => { if (!c.userData.paint) c.visible = state.supports; });
      // pieza pequeña: el cabezal se estaciona arriba para no tapar la vista de cerca
      const sz = state.model.size, [bx, , bz] = C.maquina.volumen_mm;
      const small = Math.max(sz.x, sz.y, sz.z) * s < bx * 0.35;
      viewer.printer.setHeight(small ? bz * 0.8 : sz.y * s);
      renderPlateNav(); // sin placas: ocultar la navegación del archivo anterior
      return;
    }

    const [bx, by] = C.maquina.volumen_mm;
    const gap = 70;
    const cols = Math.ceil(Math.sqrt(parts.length)), rows = Math.ceil(parts.length / cols);
    const group = new THREE.Group();
    const bedMat = new THREE.MeshStandardMaterial({ color: 0x24272e, roughness: 0.7, metalness: 0.3 });
    const e = 0.02;

    viewer.plateViews = [];
    parts.forEach((p, i) => {
      const ox = (i % cols - (cols - 1) / 2) * (bx + gap);
      const oz = (Math.floor(i / cols) - (rows - 1) / 2) * (by + gap);
      const sub = new THREE.Group();

      const bed = new THREE.Mesh(new THREE.BoxGeometry(bx + 8, 5, by + 8), bedMat);
      bed.position.set(ox, -2.5, oz);
      const grid = new THREE.GridHelper(bx, bx / 16, 0x4a505e, 0x2d313b);
      grid.position.set(ox, 0.2, oz);
      sub.add(bed, grid);

      const b = p.b;
      const w = (b.x1 - b.x0) * s, d = (b.z1 - b.z0) * s;
      const lift = p.minY * s;
      const top = b.y1 * s - lift;
      const planes = [
        new THREE.Plane(new THREE.Vector3(1, 0, 0), -(ox - w / 2) + e),
        new THREE.Plane(new THREE.Vector3(-1, 0, 0), ox + w / 2 + e),
        new THREE.Plane(new THREE.Vector3(0, 1, 0), -(b.y0 * s - lift) + e),
        new THREE.Plane(new THREE.Vector3(0, -1, 0), top + e),
        new THREE.Plane(new THREE.Vector3(0, 0, 1), -(oz - d / 2) + e),
        new THREE.Plane(new THREE.Vector3(0, 0, -1), oz + d / 2 + e),
      ];
      const nPieces = p.pieces && p.pieces.length > 1 ? p.pieces.length : 1;
      const fronts = Array.from({ length: nPieces }, () =>
        new THREE.MeshStandardMaterial({ color: viewer.material.color, roughness: 0.5, metalness: 0.05, clippingPlanes: planes }));
      // el interior que se ve por el corte se pinta de color acento: así se nota la cara de corte
      // solo las piezas cortadas muestran la cara de corte en verde; las enteras, su interior oscuro
      const isCut = !parts.packed && !state.model.multi;
      const backMat = new THREE.MeshBasicMaterial({ color: isCut ? ACCENT : 0x1b1d24, side: THREE.BackSide, clippingPlanes: planes });
      const front = nPieces > 1 ? fronts : fronts[0];
      const back = nPieces > 1 ? fronts.map(() => backMat) : backMat;
      viewer.partMats.push(fronts);
      const cx = ((b.x0 + b.x1) / 2) * s, cz = ((b.z0 + b.z1) / 2) * s;
      for (const mt of [front, back]) {
        const mesh = new THREE.Mesh(p.geo || state.model.geo, mt);
        mesh.userData.shared = true; // la malla del modelo no se libera al redibujar
        if (mt === front) {
          Object.assign(mesh.userData, { part: i, planes });
          if (state.supports) {
            const sm = supportMesh(p.supCols || state.model.supCols, viewer.supportMat.clone());
            sm.material.clippingPlanes = planes;
            mesh.add(sm);
          }
        }
        sub.add(mesh);
        mesh.scale.setScalar(s);
        mesh.position.set(ox - cx, -lift, oz - cz);
      }

      // nombre de la placa y debajo sus medidas (en celular, más grande para que se lea)
      const narrow = viewer.el.clientWidth < 520;
      const label = textSprite(`PLACA ${p.label || i + 1}`, narrow ? 56 : 34, fmtDims([(b.x1 - b.x0) * s, (b.z1 - b.z0) * s, p.h * s]));
      label.position.set(ox, Math.max(top, 40) + 45, oz);
      sub.add(label);
      group.add(sub);
      viewer.plateViews.push({ sub, ox, oz, top, label });
    });

    viewer.scene.add(group);
    viewer.partsGroup = group;
    viewer.layout = { w: cols * (bx + gap), d: rows * (by + gap) };
    renderPlateNav();
    if (wasFocused) fitCamera();
  }

  // Columnas de soporte (en unidades del modelo) como un solo bloque de cajitas.
  // La malla se guarda por arreglo de columnas: no se rehace en cada cambio de precio.
  const supportGeos = new WeakMap();
  function supportMesh(cols, mat) {
    let geo = supportGeos.get(cols);
    if (!geo && C.soportes.tipo === "arbol") {
      geo = treeGeometry(cols);
      supportGeos.set(cols, geo);
    }
    if (!geo) {
      const n = cols.length / 4, h = 1; // media anchura: deja ~0,5 mm de luz entre columnas
      const pos = new Float32Array(n * 24), idx = new Uint32Array(n * 36);
      const F = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 3, 7, 6, 3, 6, 2, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5];
      for (let c = 0; c < n; c++) {
        const [x, z, y0, y1] = cols.subarray(c * 4, c * 4 + 4);
        const v = [[x - h, y0, z - h], [x + h, y0, z - h], [x + h, y1, z - h], [x - h, y1, z - h],
          [x - h, y0, z + h], [x + h, y0, z + h], [x + h, y1, z + h], [x - h, y1, z + h]];
        v.forEach((p, k) => pos.set(p, c * 24 + k * 3));
        F.forEach((f, k) => { idx[c * 36 + k] = c * 8 + f; });
      }
      geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      geo.setIndex(new THREE.BufferAttribute(idx, 1));
      geo.computeVertexNormals();
      supportGeos.set(cols, geo);
    }
    const m = new THREE.Mesh(geo, mat);
    m.userData.shared = true; // se reutiliza al redibujar
    m.raycast = () => {}; // no estorba al pintar piezas con clic
    return m;
  }

  // Soporte árbol: en cada zona de ~12 mm un tronco sube desde abajo y se abre en ramas
  // hasta los puntos de la pieza que hay que sostener (como el soporte orgánico de Bambu Studio)
  function treeGeometry(cols) {
    const n = cols.length / 4, G = 12, zonas = new Map(), parts = [];
    const UP = new THREE.Vector3(0, 1, 0), V = (x, y, z) => new THREE.Vector3(x, y, z);
    for (let c = 0; c < n; c++) {
      const [x, z, y0, y1] = cols.subarray(c * 4, c * 4 + 4);
      const k = `${Math.floor(x / G)},${Math.floor(z / G)},${Math.round(y0)}`; // misma zona y mismo piso
      if (!zonas.has(k)) zonas.set(k, []);
      zonas.get(k).push([x, z, y0, y1]);
    }
    const rama = (a, b, r0, r1) => {
      const d = b.clone().sub(a), L = d.length();
      if (L < 0.1) return;
      const g = new THREE.CylinderGeometry(r1, r0, L, 6, 1, true).translate(0, L / 2, 0);
      g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(UP, d.normalize()));
      parts.push(g.translate(a.x, a.y, a.z));
    };
    for (const pts of zonas.values()) {
      const paso = Math.ceil(pts.length / 10); // hasta ~10 ramas por árbol
      const puntas = pts.filter((_, i) => i % paso === 0);
      const cx = pts.reduce((a, p) => a + p[0], 0) / pts.length, cz = pts.reduce((a, p) => a + p[1], 0) / pts.length;
      const piso = Math.min(...pts.map((p) => p[2])), techo = Math.min(...pts.map((p) => p[3]));
      const nudo = V(cx, piso + (techo - piso) * 0.6, cz);
      rama(V(cx, piso, cz), nudo, 1.6, 1.1);
      for (const [x, z, , y1] of puntas) rama(nudo, V(x, y1 - 0.2, z), 0.9, 0.35);
    }
    return parts.length ? mergeGeos(parts) : new THREE.BufferGeometry();
  }

  // Colores del visor según el color de cada pieza
  function paintViews() {
    const hex = (i, j) => (colorsOf(i)[colorOf(i, j)] || colorsOf(i)[0]).hex; // cada placa con su material
    viewer.material.color.set(hex(0, 0)); // en multicolor, la paleta es el pincel: no tiñe la pieza
    if (viewer.mesh && Array.isArray(viewer.mesh.material)) {
      viewer.mesh.material.forEach((mt, j) => mt.color.set(hex(0, j)));
    }
    (viewer.partMats || []).forEach((mats, i) => mats.forEach((mt, j) => mt.color.set(hex(i, j))));
  }

  // Pintura con pincel: un color por cara, guardado en la malla original (el modelo o la placa del 3MF).
  // Las piezas acomodadas en placas apuntan a la malla original con srcFace.
  const paintSrc = (g) => (g.userData.paintRoot ? [g.userData.paintRoot, g.userData.srcFace] : [g, null]);

  // pinta (o borra) las caras dentro del radio del pincel que miran a la cámara
  function brushAt(hit) {
    const mesh = hit.object, g = mesh.geometry, [root, map] = paintSrc(g), u = root.userData, plate = mesh.userData.part || 0;
    if (oneFilament(matOf(plate))) return; // sin AMS no hay detalles en otro color
    const tono = state.brush.tool === "borrar" ? -1 : brushColor(plate);
    if (tono == null) return;
    if (!u.paint) u.paint = new Int8Array(root.attributes.position.count / 3).fill(-1);
    const pos = g.attributes.position.array, nrm = g.attributes.normal.array, nF = pos.length / 9;
    const p = mesh.worldToLocal(hit.point.clone()), cam = mesh.worldToLocal(viewer.camera.position.clone());
    const r2 = (state.brush.mm / mesh.scale.x) ** 2; // radio en mm reales → unidades del modelo
    for (let f = 0, o = 0; f < nF; f++, o += 9) {
      const cx = (pos[o] + pos[o + 3] + pos[o + 6]) / 3, cy = (pos[o + 1] + pos[o + 4] + pos[o + 7]) / 3, cz = (pos[o + 2] + pos[o + 5] + pos[o + 8]) / 3;
      if ((cx - p.x) ** 2 + (cy - p.y) ** 2 + (cz - p.z) ** 2 > r2 && f !== hit.faceIndex) continue;
      // las caras de atrás no: el pincel no atraviesa paredes delgadas
      if (nrm[o] * (cam.x - cx) + nrm[o + 1] * (cam.y - cy) + nrm[o + 2] * (cam.z - cz) <= 0) continue;
      u.paint[map ? map[f] : f] = tono;
    }
    u.paintVer = (u.paintVer || 0) + 1;
    renderPaint();
  }

  function clearPaint() {
    const m = state.model;
    if (!m) return;
    for (const g of [m.geo, ...(m.plates || []).map((pl) => pl.geo)]) {
      if (g.userData.paint) { g.userData.paint = null; g.userData.paintVer = (g.userData.paintVer || 0) + 1; }
    }
  }

  // Lo pintado se dibuja como una capa de triángulos de color encima de cada vista de la pieza
  function renderPaint() {
    const meshes = [];
    if (viewer.mesh && viewer.mesh.visible) meshes.push(viewer.mesh);
    if (viewer.partsGroup) viewer.partsGroup.traverse((o) => o.userData.planes && meshes.push(o));
    const tint = new THREE.Color();
    for (const mesh of meshes) {
      const g = mesh.geometry, [root, map] = paintSrc(g), paint = root.userData.paint;
      const k = matOf(mesh.userData.part || 0), cols = C.materiales[k].colores;
      const on = state.acabado === "multi" && !oneFilament(k);
      const key = on && paint ? `${root.userData.paintVer}|${k}` : "";
      let ov = mesh.children.find((c) => c.userData.paint);
      if (ov && ov.userData.key === key) continue;
      if (ov) { mesh.remove(ov); ov.geometry.dispose(); ov.material.dispose(); }
      if (!key) continue;
      const pos = g.attributes.position.array, nrm = g.attributes.normal.array, nF = pos.length / 9;
      const P = [], N = [], K = [];
      for (let f = 0; f < nF; f++) {
        const c = paint[map ? map[f] : f];
        if (c < 0) continue;
        tint.set((cols[c] || cols[0]).hex);
        for (let k = f * 9; k < f * 9 + 9; k++) { P.push(pos[k]); N.push(nrm[k]); }
        K.push(tint.r, tint.g, tint.b, tint.r, tint.g, tint.b, tint.r, tint.g, tint.b);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(P, 3));
      geo.setAttribute("normal", new THREE.Float32BufferAttribute(N, 3));
      geo.setAttribute("color", new THREE.Float32BufferAttribute(K, 3));
      ov = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.05,
        polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4, clippingPlanes: mesh.userData.planes || null }));
      ov.userData = { paint: true, key };
      mesh.add(ov);
    }
  }

  // Multicolor: clic (sin arrastrar) sobre una pieza la pinta con el color elegido;
  // con el pincel, arrastrar sobre la pieza pinta (fuera de ella, el arrastre gira la cámara)
  function initPainting() {
    const ray = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    let down = null, stroke = false, pending = null;
    const canvas = viewer.renderer.domElement;
    const pick = (e) => {
      const rect = canvas.getBoundingClientRect();
      ndc.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
      ray.setFromCamera(ndc, viewer.camera);
      const targets = viewer.partsGroup
        ? (() => { const list = []; viewer.partsGroup.traverse((o) => o.userData.planes && o.parent.visible && list.push(o)); return list; })()
        : [viewer.mesh];
      // las placas comparten la malla: descartar choques en zonas recortadas o en otra placa
      return ray.intersectObjects(targets, false).find((h) =>
        !h.object.userData.planes || h.object.userData.planes.every((pl) => pl.distanceToPoint(h.point) >= -0.05));
    };
    // en captura: si el trazo empieza sobre la pieza, la cámara no se mueve
    canvas.addEventListener("pointerdown", (e) => {
      if (state.acabado !== "multi" || state.brush.tool === "pieza" || !state.model || e.button !== 0) return;
      const hit = pick(e);
      if (!hit) return;
      viewer.controls.enabled = false;
      stroke = true;
      canvas.setPointerCapture(e.pointerId);
      brushAt(hit);
    }, true);
    canvas.addEventListener("pointermove", (e) => {
      if (!stroke) return;
      const first = !pending;
      pending = e;
      if (first) requestAnimationFrame(() => { const hit = stroke && pick(pending); pending = null; if (hit) brushAt(hit); });
    });
    const end = () => {
      if (!stroke) return;
      stroke = false;
      viewer.controls.enabled = true;
      update();
    };
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);

    canvas.addEventListener("pointerdown", (e) => { down = [e.clientX, e.clientY]; });
    canvas.addEventListener("pointerup", (e) => {
      if (!down || state.acabado !== "multi" || state.brush.tool !== "pieza" || !state.model) return;
      const moved = Math.hypot(e.clientX - down[0], e.clientY - down[1]);
      down = null;
      if (moved > 5) return; // fue un giro de cámara
      const hit = pick(e);
      if (!hit) return;
      const i = hit.object.userData.part || 0;
      const pieces = (state.lastParts[i] && state.lastParts[i].r.pieces) || [];
      const src = state.lastParts[i].pieces || [];
      let j = 0;
      if (src.length > 1) j = Math.max(0, src.findIndex((pc) => hit.faceIndex >= pc.start && hit.faceIndex < pc.start + pc.count));
      if (!pieces.length) return;
      const c = brushColor(i);
      if (c == null) return;
      if (oneFilament(matOf(i))) state.plateColors[i] = c; // la placa completa va en un solo filamento
      else state.pieceColors[`${i}:${j}`] = c;
      renderSwatches();
      update();
    });
  }

  /* Ver todas las placas o una sola */
  function focusPlate(i) {
    const views = viewer.plateViews || [];
    viewer.focus = i == null || i < 0 || i >= views.length ? null : i;
    views.forEach((v, k) => { v.sub.visible = viewer.focus === null || k === viewer.focus; });
    if (viewer.focus === null) {
      fitCamera();
    } else {
      const v = views[viewer.focus];
      const dist = C.maquina.volumen_mm[0] * 1.7;
      viewer.camera.position.set(v.ox + dist * 0.6, dist * 0.6, v.oz + dist * 0.8);
      viewer.controls.target.set(v.ox, Math.min(v.top, 160) / 2, v.oz);
    }
    renderPlateNav();
    document.querySelectorAll("#plates .plate[data-focus]")
      .forEach((el) => el.classList.toggle("active", +el.dataset.focus === viewer.focus));
  }

  function renderPlateNav() {
    const views = viewer.plateViews || [];
    const nav = $("#plate-nav");
    nav.hidden = views.length < 2;
    if (nav.hidden) return;
    const btn = (label, i, title) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.title = title;
      b.className = viewer.focus === i ? "active" : "";
      b.onclick = () => focusPlate(i);
      return b;
    };
    const labels = state.lastParts || [];
    $("#pn-chips").replaceChildren(btn("Todas", null, "Ver todas las placas"),
      ...views.map((v, i) => btn(String((labels[i] && labels[i].label) || i + 1), i, `Ver solo la placa ${i + 1}`)));
  }

  // anterior/siguiente recorre: Todas → 1 → 2 → … → Todas
  function stepPlate(dir) {
    const n = (viewer.plateViews || []).length;
    if (!n) return;
    const order = [null, ...Array.from({ length: n }, (_, i) => i)];
    const at = order.indexOf(viewer.focus);
    focusPlate(order[(at + dir + order.length) % order.length]);
  }

  const contrast = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    const l = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
    return l > 0.6 ? "#0a0b0f" : "#ffffff";
  };

  // Uno o varios archivos. Varios STL = un proyecto en piezas: se acomodan en las placas.
  function loadFiles(files) {
    if (!files.length) return;
    // límite de tamaño: los archivos muy pesados bloquean el navegador del cliente
    const maxMb = (C.subida && C.subida.archivo_max_mb) || 100;
    const totalMb = files.reduce((a, f) => a + f.size, 0) / 1048576;
    if (totalMb > maxMb) {
      const quien = files.length > 1 ? "Tus archivos pesan" : `Tu archivo pesa`;
      const msg = `${quien} ${dec(totalMb, 1)} MB y el máximo es ${maxMb} MB. Reduce la malla en tu programa de diseño o escríbenos por WhatsApp y te lo cotizamos a mano.`;
      showWarn(msg);
      toast(`⚠ ${msg}`, 12000);
      return;
    }
    state.sourceFiles = files; // se envían con el pedido (comprimidos)
    state.multi = null;
    if (files.length === 1) return loadFile(files[0]);
    loadMany(files);
  }

  // Varios archivos a la vez (STL y/o 3MF). Por defecto cada STL va en su propia placa, para que
  // el cliente vea todos los que cargó; con "Acomodar juntas" se reparten en menos placas.
  function loadMany(files) {
    const total = files.reduce((a, f) => a + f.size, 0);
    const sub = `${files.length} archivos · ${dec(total / 1048576, 1)} MB`;
    let done = 0;
    showLoader("Leyendo archivos… 0%", 0, sub);
    Promise.all(files.map((f) => f.arrayBuffer().then((buf) => {
      done += f.size;
      showLoader(`Leyendo archivos… ${Math.round((done / total) * 100)}%`, done / total, sub);
      return { name: f.name, buf };
    }))).then((list) => {
      showLoader("Preparando las placas…", null, sub);
      requestAnimationFrame(() => setTimeout(() => {
        try {
          const loader = new THREE.STLLoader();
          const stl = [], mf = [];
          for (const { name, buf } of list) {
            if (/\.3mf$/i.test(name)) {
              // un 3MF trae sus propias placas: se respetan tal cual
              parse3MFBuffer(buf, C.maquina.volumen_mm, () => {}).plates.forEach((pl) =>
                mf.push({ ...pl, pieces: pl.pieces.map((pc) => ({ ...pc, name: pc.name || name })) }));
            } else {
              let geo = loader.parse(buf);
              if (geo.index) geo = geo.toNonIndexed();
              stl.push({ name, pos: geo.attributes.position.array });
            }
          }
          const [bx, by, bz] = C.maquina.volumen_mm;
          const tooBig = stl.filter((it) => {
            let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
            for (let i = 0; i < it.pos.length; i += 3) {
              x0 = Math.min(x0, it.pos[i]); x1 = Math.max(x1, it.pos[i]);
              y0 = Math.min(y0, it.pos[i + 1]); y1 = Math.max(y1, it.pos[i + 1]);
              z0 = Math.min(z0, it.pos[i + 2]); z1 = Math.max(z1, it.pos[i + 2]);
            }
            return x1 - x0 > bx || y1 - y0 > by || z1 - z0 > bz;
          });
          if (tooBig.length) {
            hideLoader();
            showWarn(`${tooBig.map((t) => t.name).join(", ")} no ${tooBig.length === 1 ? "cabe" : "caben"} en la ${C.maquina.nombre}. Cárgalo solo para dividirlo en placas, o escríbenos.`);
            return;
          }
          state.multi = { stl, mf, name: projectName(list.map((f) => f.name)) };
          showMany();
        } catch (e) {
          failLoad(e, "archivo");
        }
      }, 30));
    }).catch((e) => failLoad(e, "archivo"));
  }

  // arma las placas según la opción elegida: una por archivo o acomodadas juntas
  function showMany() {
    const { stl, mf, name } = state.multi, bed = C.maquina.volumen_mm;
    const sueltas = state.agrupar ? packPieces(stl, bed) : stl.map((it) => packPieces([it], bed)[0]);
    const plates = [...sueltas, ...mf].map((pl, i) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(pl.positions, 3));
      return { id: i + 1, geo, pieces: pl.pieces };
    });
    finishLoad({ origen: "auto", plates }, name);
  }

  function renderPackChips() {
    const box = $("#pack-chips"), m = state.multi;
    box.hidden = !m || m.stl.length < 2;
    if (box.hidden) return;
    box.replaceChildren(
      chip("Una placa por archivo", !state.agrupar, () => { if (state.agrupar) { state.agrupar = false; showMany(); } }),
      chip("Acomodar juntas (ahorra placas)", state.agrupar, () => { if (!state.agrupar) { state.agrupar = true; showMany(); } }));
  }

  // "HHH-GAMER_v3_1_letras.stl", "HHH-GAMER_v3_2_tapa.stl"… → "HHH-GAMER_v3 (4 STL)"
  function projectName(names) {
    let pre = names[0];
    for (const n of names) while (!n.startsWith(pre)) pre = pre.slice(0, -1);
    pre = pre.replace(/[\s_\-.]+\d*$/, "").replace(/[\s_\-.]+$/, "");
    return `${pre || "Proyecto"} (${names.length} archivos)`;
  }

  function loadFile(file) {
    if (!file) return;
    const ext = (file.name.match(/\.(stl|3mf)$/i) || [])[1];
    if (!ext) {
      showWarn("Solo se aceptan archivos .STL o .3MF");
      return;
    }
    const mb = file.size / 1048576;
    const sub = `${file.name} · ${mb < 1 ? Math.max(1, Math.round(file.size / 1024)) + " KB" : dec(mb, 1) + " MB"}`;
    showLoader("Leyendo archivo…", 0, sub);
    const reader = new FileReader();
    reader.onprogress = (e) => {
      if (e.lengthComputable) showLoader(`Leyendo archivo… ${Math.round((e.loaded / e.total) * 100)}%`, e.loaded / e.total, sub);
    };
    reader.onerror = () => {
      hideLoader();
      showWarn("No se pudo leer el archivo.");
    };
    reader.onload = () => {
      if (ext.toLowerCase() === "3mf") {
        read3MF(reader.result, sub)
          .then((res) => finishLoad(res, file.name))
          .catch((e) => failLoad(e, ext));
        return;
      }
      // el STL se analiza en la página: primero se pinta el aviso y luego se procesa
      showLoader("Procesando modelo 3D…", null, sub);
      requestAnimationFrame(() => setTimeout(() => {
        try {
          const geo = new THREE.STLLoader().parse(reader.result);
          finishLoad({ origen: "archivo", plates: [{ id: 1, geo }] }, file.name);
        } catch (e) {
          failLoad(e, ext);
        }
      }, 30));
    };
    reader.readAsArrayBuffer(file);
  }

  // 3MF en segundo plano (worker3mf.js) con progreso real; si el navegador no permite
  // workers (p. ej. abriendo index.html con doble clic) se lee en la misma página
  function read3MF(buffer, sub) {
    const bed = C.maquina.volumen_mm;
    const toGeos = (res) => ({
      origen: res.origen,
      plates: res.plates.map((pl) => {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.BufferAttribute(pl.positions, 3));
        return { id: pl.id, geo, pieces: pl.pieces };
      }),
    });
    const progress = (stage, p) => showLoader(p >= 1 || p == null ? stage : `${stage} ${Math.round(p * 100)}%`, p, sub);
    const inPage = () => new Promise((resolve, reject) => {
      showLoader("Procesando 3MF…", null, sub);
      setTimeout(() => {
        try { resolve(toGeos(parse3MFBuffer(buffer, bed, progress))); } catch (e) { reject(e); }
      }, 30);
    });
    let worker;
    try {
      worker = new Worker("worker3mf.js?v=1");
    } catch (e) {
      return inPage();
    }
    return new Promise((resolve, reject) => {
      worker.onmessage = (e) => {
        const m = e.data;
        if (m.type === "progress") progress(m.stage, m.p);
        else {
          worker.terminate();
          if (m.type === "done") resolve(toGeos(m.res));
          else reject(new Error(m.message));
        }
      };
      worker.onerror = (e) => {
        e.preventDefault();
        worker.terminate();
        inPage().then(resolve, reject);
      };
      worker.postMessage({ buffer, bed }, [buffer]);
    });
  }

  function finishLoad(res, name) {
    try {
      const list = res.plates;
      if (!list[0].geo.attributes.position.count) throw new Error("vacío");
      showLoader("Calculando volumen y costos…", null);
      requestAnimationFrame(() => setTimeout(() => {
        try {
          if (list.length === 1) showModel(list[0].geo, name, true, list[0].pieces);
          else showPlates(list, name, res.origen === "auto");
        } catch (e) {
          failLoad(e, name.split(".").pop());
          return;
        }
        hideLoader();
      }, 30));
    } catch (e) {
      failLoad(e, name.split(".").pop());
    }
  }

  function failLoad(e, ext) {
    console.error(e);
    hideLoader();
    showWarn(`No se pudo leer el archivo. Verifica que sea un ${String(ext).toUpperCase()} válido.`);
  }

  // progreso: número de 0 a 1, o null para una barra indeterminada
  function showLoader(text, progress, sub) {
    $("#loader").hidden = false;
    $("#loader-text").textContent = text;
    if (sub !== undefined) $("#loader-sub").textContent = sub;
    const bar = $("#loader-bar");
    bar.parentElement.classList.toggle("indeterminate", progress === null);
    bar.style.width = progress === null ? "" : `${Math.round(progress * 100)}%`;
  }

  function hideLoader() {
    $("#loader").hidden = true;
  }

  function showWarn(msg) {
    const w = $("#warn");
    w.textContent = msg || "";
    w.hidden = !msg;
  }

  /* ---------------- cálculo ---------------- */
  // Una placa: vol (mm³), area (mm²) y h (mm) ya escalados
  // Una placa con sus piezas (cada una puede ir en otro color). Valores ya escalados.
  // Detalles pintados con el pincel en esta placa: por color, tramos de altura [lo, hi, lo, hi…] (mm ya escalados)
  function platePaint(p, s) {
    const g = p.geo || state.model.geo, [root, map] = paintSrc(g), paint = root.userData.paint;
    if (!paint) return null;
    const pos = g.attributes.position.array, nF = pos.length / 9, b = p.geo ? null : p.b;
    const out = new Map();
    for (let f = 0, o = 0; f < nF; f++, o += 9) {
      const c = paint[map ? map[f] : f];
      if (c < 0) continue;
      if (b) { // pieza cortada: solo lo pintado dentro de esta placa
        const cx = (pos[o] + pos[o + 3] + pos[o + 6]) / 3, cy = (pos[o + 1] + pos[o + 4] + pos[o + 7]) / 3, cz = (pos[o + 2] + pos[o + 5] + pos[o + 8]) / 3;
        if (cx < b.x0 || cx > b.x1 || cy < b.y0 || cy > b.y1 || cz < b.z0 || cz > b.z1) continue;
      }
      const y0 = Math.min(pos[o + 1], pos[o + 4], pos[o + 7]), y1 = Math.max(pos[o + 1], pos[o + 4], pos[o + 7]);
      if (!out.has(c)) out.set(c, []);
      out.get(c).push((y0 - p.minY) * s, (y1 - p.minY) * s);
    }
    return out.size ? out : null;
  }

  function calcPart(pieces, h, paint, matKey) {
    const mat = C.materiales[matKey];
    const P = C.impresion, K = C.costos, M = C.multicolor;
    const noz = nozzle(), capa = layerHeight(), lw = noz.d * 1.05;
    const S = C.soportes;

    let printed = 0, filamento = 0, grams = 0, interior = 0, volumen = 0, supG = 0, bordeG = 0, supMm3 = 0;
    const B = C.borde;
    // laminado simulado capa por capa (si las piezas traen su perfil; las placas cortadas usan la estimación por volumen)
    const lam = C.laminado && pieces.every((pc) => pc.prof) ? laminarPlaca(pieces, capa) : null;
    pieces.forEach((pc, j) => {
      pc.color = mat.colores[pc.colorIdx] || mat.colores[0];
      const shell = Math.min(pc.vol, pc.area * P.perimetros * lw);
      // soporte: rejilla rala bajo los voladizos + capas de contacto más densas
      pc.sopNeed = lam ? soporteDe(pc, pc.minY, pc.sc) : pc.supVol * S.densidad + pc.supArea * S.contacto_mm;
      const sop = state.supports ? pc.sopNeed : 0;
      supG += (sop / 1000) * mat.densidad;
      supMm3 += sop;
      // borde de adherencia: una capa de B.ancho_mm alrededor de la base (solo piezas que tocan la cama)
      const b = state.brim && B && pc.base && pc.minY < 0.5 ? pc.base : null;
      const borde = b ? (2 * (b[2] - b[0] + b[3] - b[1]) * B.ancho_mm + 4 * B.ancho_mm ** 2) * capa : 0;
      bordeG += (borde / 1000) * mat.densidad;
      const pr = (lam ? lam.volPieza[j] : shell + (pc.vol - shell) * (state.infill / 100)) + sop + borde;
      interior += lam ? lam.ralo.reduce((a, v) => a + v, 0) * capa / pieces.length : pc.vol - shell; // lo único que cambia con el relleno
      volumen += pc.vol;
      pc.grams = (pr / 1000) * mat.densidad;
      printed += pr;
      grams += pc.grams;
      filamento += (pc.grams / 1000) * priceKg(matKey) * (1 + pc.color.recargo);
    });

    // varios colores en la misma placa: en cada capa donde conviven, el AMS cambia de filamento.
    // Los detalles pintados con pincel cuentan en las capas donde aparecen.
    const L = Math.ceil(h / capa);
    const pinta = [...(paint || [])].map(([c, segs]) => {
      const on = new Uint8Array(L);
      for (let k = 0; k < segs.length; k += 2) {
        for (let l = Math.max(0, Math.floor(segs[k] / capa)), e = Math.min(L - 1, Math.floor(segs[k + 1] / capa)); l <= e; l++) on[l] = 1;
      }
      return [c, on];
    });
    const pieceColors = [...new Set(pieces.map((pc) => pc.colorIdx))];
    const colors = [...new Set([...pieceColors, ...pinta.map(([c]) => c)])];
    let cambios = 0;
    if (colors.length > 1 && M.ams) {
      const ranges = pieceColors.map((c) => {
        const own = pieces.filter((pc) => pc.colorIdx === c);
        return [c, Math.min(...own.map((pc) => pc.minY)), Math.max(...own.map((pc) => pc.maxY))];
      });
      for (let l = 0; l < L; l++) {
        const z = (l + 0.5) * capa, here = new Set();
        for (const [c, lo, hi] of ranges) if (z >= lo && z <= hi) here.add(c);
        for (const [c, on] of pinta) if (on[l]) here.add(c);
        if (here.size > 1) cambios += here.size - 1;
      }
    }
    const purgaG = cambios * M.purga_g_por_cambio;
    // color con el que arranca la placa (pieza más baja) y con el que termina (pieza más alta)
    const first = pieces.reduce((a, pc) => (pc.minY < a.minY ? pc : a), pieces[0]).colorIdx;
    const last = pieces.reduce((a, pc) => (pc.maxY > a.maxY ? pc : a), pieces[0]).colorIdx;

    const meters = (grams / mat.densidad) * 1000 / FIL_AREA / 1000;
    const flow = Math.min(capa * lw * noz.velocidad * P.eficiencia, mat.flujo_max_mm3_s || Infinity, P.flujo_max_mm3_s * P.eficiencia); // mm³/s
    const layers = h / capa;
    if (lam && window.__laminado) Object.assign(lam, { supV: pieces.reduce((a, pc) => a + pc.supVol, 0), supA: pieces.reduce((a, pc) => a + pc.supArea, 0) });
    const hours = lam ? tiempoPlaca(lam, capa, supMm3, mat.flujo_max_mm3_s) : (printed / flow + layers * P.seg_por_capa) / 3600;
    const color = mat.colores[pieces[0].colorIdx] || mat.colores[0];
    const kwh = hours * (C.energia.potencia_w / 1000);
    const energia = kwh * C.energia.precio_kwh;
    const maquina = hours * machineHour();
    // mano de obra de esta placa: preparar la impresión y, si aplica, quitar soportes.
    // Sin AMS, cada color extra es otra tanda de impresión que hay que preparar.
    const tandas = M.ams ? 1 : colors.length;
    const minutos = K.min_preparacion * tandas + (supG >= 1 ? S.min_retirar + supG * S.min_por_g : 0) + (bordeG > 0 ? B.min_retirar : 0);
    const manoObra = (minutos / 60) * K.mano_obra_hora;
    const riesgo = (filamento + energia + maquina) * K.margen_fallos;
    const costo = filamento + energia + maquina + manoObra + riesgo;
    const margen = costo * K.margen_ganancia;
    return { grams, meters, hours, layers, kwh, minutos, filamento, energia, maquina, manoObra, riesgo, margen,
      precio: costo + margen, color, colors: colors.length, cambios, purgaG, first, last, pieces, interior, volumen, supG,
      paintColors: pinta.map(([c]) => c) };
  }

  // Laminado simulado de una placa, capa por capa y pieza por pieza: área de paredes (contorno × ancho de
  // línea × paredes, sin pasarse del área de la sección), pisos y techos sólidos (lo que no tiene pieza
  // encima o debajo en las capas vecinas) y relleno ralo (lo demás). Todo en mm ya escalados.
  // parámetros del laminado para la calidad elegida (Detalle tiene su propia calibración)
  const laminado = () => ({ ...C.laminado, ...((C.laminado.por_calidad || {})[state.calidad] || {}) });

  function laminarPlaca(pieces, h) {
    const Lm = laminado(), n = C.impresion.perimetros, lw = nozzle().d * 1.05;
    const techo = Math.max(Lm.capas_techo, Math.ceil(Lm.techo_mm / h)), piso = Math.max(Lm.capas_piso, Math.ceil(Lm.piso_mm / h));
    const L = Math.max(1, Math.round(Math.max(...pieces.map((pc) => pc.maxY)) / h));
    const pared = new Float32Array(L), solido = new Float32Array(L), ralo = new Float32Array(L), contorno = new Float32Array(L), islas = new Float32Array(L), voladizo = new Float32Array(L);
    const volPieza = pieces.map((pc) => {
      const A = new Float32Array(L), P = new Float32Array(L), { dy, per, area, isl, cuelga } = pc.prof;
      for (let l = 0; l < L; l++) {
        const k = Math.floor(((l + 0.5) * h - pc.minY) / pc.sc / dy);
        if (k < 0 || k >= per.length) continue;
        A[l] = area[k] * pc.sc * pc.sc;
        P[l] = per[k] * pc.sc;
        islas[l] += isl ? isl[k] : 1;
        voladizo[l] += cuelga ? cuelga[k] * pc.sc : 0;
      }
      let v = 0;
      for (let l = 0; l < L; l++) {
        if (!A[l]) continue;
        const w = Math.min(A[l], P[l] * lw * n), dentro = A[l] - w;
        let arriba = Infinity, abajo = Infinity;
        for (let j = 1; j <= techo; j++) arriba = Math.min(arriba, l + j < L ? A[l + j] : 0);
        for (let j = 1; j <= piso; j++) abajo = Math.min(abajo, l - j >= 0 ? A[l - j] : 0);
        const s = Math.min(dentro, Math.max(0, A[l] - arriba, A[l] - abajo));
        pared[l] += w;
        solido[l] += s;
        ralo[l] += dentro - s;
        contorno[l] += P[l];
        v += h * (w + s + (dentro - s) * (state.infill / 100));
      }
      return v * (Lm.factor_material || 1);
    });
    return { L, h, lw, pared, solido, ralo, contorno, islas, voladizo, volPieza };
  }

  // Tiempo de una placa: cada capa suma lo que tarda en hacer paredes, sólidos y relleno (segundos por mm
  // de recorrido, calibrados con Bambu Studio) y nunca baja del tiempo mínimo de enfriamiento por capa.
  // flujo: mm³/s que admite el material; los lentos (TPU) no pueden extruir a la velocidad del PLA
  function tiempoPlaca(lam, h, supMm3, flujo) {
    const Lm = laminado(), d = state.infill / 100;
    let seg = Lm.seg_inicio + (Lm.seg_preparacion || 0) + (Lm.timelapse_seg_capa || 0) * lam.L;
    for (let l = 0; l < lam.L; l++) {
      const lineas = (Lm.s_pared * lam.pared[l] + Lm.s_solido * lam.solido[l] + Lm.s_relleno * lam.ralo[l] * d) / lam.lw;
      const minimo = flujo ? (h * (lam.pared[l] + lam.solido[l] + lam.ralo[l] * d)) / flujo : 0;
      const t = Math.max(lineas, minimo)
        + Lm.s_contorno * lam.contorno[l] + Lm.s_voladizo * lam.voladizo[l] + Lm.s_isla * lam.islas[l] + Lm.seg_capa;
      seg += Math.max(t, Lm.seg_min_capa);
    }
    seg += Math.max((Lm.s_soporte * supMm3) / (h * lam.lw), flujo ? supMm3 / flujo : 0);
    if (window.__laminado) window.__laminado.push({ ...lam, pared: [...lam.pared], solido: [...lam.solido], ralo: [...lam.ralo], contorno: [...lam.contorno], islas: [...lam.islas], voladizo: [...lam.voladizo], supMm3, infill: state.infill, seg, supV: lam.supV, supA: lam.supA });
    return seg / 3600;
  }

  // gramos de soporte que necesita la forma de estas placas (con o sin el interruptor)
  function supportNeed(parts) {
    return parts.reduce((a, p) => a + (p.r.pieces.reduce((b, pc) => b + pc.sopNeed, 0) / 1000) * C.materiales[p.mat].densidad, 0);
  }

  // Soporte árbol de una pieza (mm³): como en Bambu, crece con el área de pared en voladizo y con la
  // altura a la que está (cada rama sube desde la cama). minY y sc: altura de la pieza en la placa y escala.
  // Sin perfil de capas (placas cortadas), se usa el aire bajo los voladizos.
  function soporteDe(pc, minY, sc) {
    const S = C.soportes;
    if (!pc.prof || !pc.prof.cuelga) return (pc.supVol || 0) * S.densidad + (pc.supArea || 0) * S.contacto_mm;
    const { dy, cuelga } = pc.prof;
    let v = 0;
    for (let k = 0; k < cuelga.length; k++) if (cuelga[k]) v += cuelga[k] * dy * sc * sc * (S.k_area + S.k_altura * (minY + (k + 0.5) * dy * sc));
    return v;
  }

  const machineHour = () => C.maquina.costo / C.maquina.vida_util_horas + C.maquina.mantenimiento_hora;
  // color de la pieza j de la placa i (en "Multicolor"; si no, el color general)
  const colorOf = (i, j) => {
    const base = plateBase(i);
    if (state.acabado !== "multi" || oneFilament(matOf(i))) return base;
    const c = state.pieceColors[`${i}:${j}`];
    return c != null ? c : base; // sin pintar: el color que había al activar multicolor
  };
  // Cada placa puede ir en otro material (p. ej. carrocería en PLA y llantas en TPU); si no, usa el general
  const matOf = (i) => state.plateMat[i] || state.mat;
  const colorsOf = (i) => C.materiales[matOf(i)].colores;
  const shortMat = (k) => C.materiales[k].nombre.split(" (")[0];
  const oneFilament = (k) => C.materiales[k].ams === false; // no pasa por el AMS: un solo color por placa
  // mismo color en otro material, buscado por nombre (cada material tiene su propia lista); null si no lo hay
  const sameColor = (k, color) => {
    const i = color ? C.materiales[k].colores.findIndex((c) => c.nombre === color.nombre && !c.agotado) : -1;
    return i < 0 ? null : i;
  };
  const plateBase = (i) => {
    if (state.plateColors[i] != null) return state.plateColors[i];
    const general = state.acabado === "multi" ? state.baseColor : state.color, k = matOf(i);
    return k === state.mat ? general : sameColor(k, C.materiales[state.mat].colores[general]) ?? firstColor(k);
  };
  // color de la paleta llevado al material de la placa; si ese material no lo tiene, se avisa
  function brushColor(i) {
    const k = matOf(i), c = C.materiales[state.mat].colores[state.color];
    if (k === state.mat) return state.color;
    const same = sameColor(k, c);
    if (same == null) toast(`${shortMat(k)} no está disponible en ${c.nombre.toLowerCase()}. Elige el color de esa placa en la lista de placas.`);
    return same;
  }
  function resetPlates() { state.plateMat = {}; state.plateColors = {}; }
  const ownPlates = () => Object.keys(state.plateMat).length + Object.keys(state.plateColors).length > 0;
  // al cambiar el material de una placa, los colores que tenía (de la otra lista) ya no aplican
  function setPlateMat(i, k) {
    const antes = C.materiales[matOf(i)].colores[plateBase(i)], previo = colorsOf(i);
    if (k === state.mat) delete state.plateMat[i]; else state.plateMat[i] = k;
    delete state.plateColors[i];
    const igual = sameColor(k, antes);
    if (igual != null && igual !== plateBase(i)) state.plateColors[i] = igual;
    Object.keys(state.pieceColors).filter((key) => key.startsWith(`${i}:`)).forEach((key) => {
      const c = sameColor(k, previo[state.pieceColors[key]]);
      if (c == null) delete state.pieceColors[key]; else state.pieceColors[key] = c;
    });
    // detalles pintados con el pincel: se conservan los colores que también existen en el material nuevo
    const p = (state.lastParts || [])[i];
    if (p && p.geo) {
      const [root, map] = paintSrc(p.geo), paint = root.userData.paint;
      if (paint) {
        for (let f = 0, n = p.geo.attributes.position.count / 3; f < n; f++) {
          const at = map ? map[f] : f;
          if (paint[at] >= 0) paint[at] = sameColor(k, previo[paint[at]]) ?? -1;
        }
        root.userData.paintVer = (root.userData.paintVer || 0) + 1;
      }
    }
  }
  const plateColor = (i) => colorOf(i, 0);

  function calculate() {
    const s = state.scale / 100, q = state.qty, K = C.costos, A = C.acabados;
    const hourCost = (min) => (min / 60) * K.mano_obra_hora;
    const base = packedParts(s) || computeParts(...splitCounts(s));
    // si cambia el reparto (tamaño, dividir…), las placas ya no son las mismas: vuelven al material general
    if (state.plateN !== base.length) { state.plateN = base.length; resetPlates(); }
    const allParts = base.map((p, i) => {
      const src = p.pieces && p.pieces.length ? p.pieces : [{ name: "", volume: p.vol, area: p.area, minY: p.minY, maxY: p.minY + p.h,
        supVol: p.supVol || 0, supArea: p.supArea || 0 }];
      const pieces = src.map((pc, j) => ({
        name: pc.name, colorIdx: colorOf(i, j), dims: (pc.dims || [0, 0, 0]).map((v) => v * s),
        vol: pc.volume * s ** 3, area: pc.area * s ** 2, minY: (pc.minY - p.minY) * s, maxY: (pc.maxY - p.minY) * s,
        supVol: (pc.supVol || 0) * s ** 3, supArea: (pc.supArea || 0) * s ** 2,
        base: pc.base ? pc.base.map((v) => v * s) : null,
        prof: pc.prof || null, sc: s, // perfil de capas para el laminado simulado
      }));
      const mat = matOf(i);
      return { ...p, idx: i, mat, label: p.label || i + 1, colorIdx: plateColor(i),
        r: calcPart(pieces, p.h * s, state.acabado === "multi" && !oneFilament(mat) ? platePaint(p, s) : null, mat) };
    });
    for (const p of allParts) p.precio = roundTo(p.r.precio * q, K.redondeo);
    // placas que el cliente quitó del pedido (siempre queda al menos una)
    for (const p of allParts) p.off = allParts.length > 1 && state.offPlates.has(p.idx);
    if (allParts.every((p) => p.off)) { allParts[0].off = false; state.offPlates.delete(0); }
    const parts = allParts.filter((p) => !p.off);

    // trabajos de todo el pedido (cada uno con su costo y su margen)
    const extras = [];
    // margenInsumos: margen distinto para materiales comprados (p. ej. LED); el trabajo usa el del taller
    const addExtra = (key, label, minutos, insumos, margenInsumos = K.margen_ganancia) => {
      const costo = hourCost(minutos) + insumos;
      const margen = hourCost(minutos) * K.margen_ganancia + insumos * margenInsumos;
      extras.push({ key, label, minutos, insumos, costo, margen, precio: roundTo(costo + margen, K.redondeo) });
    };
    // ensamble solo cuando nosotros cortamos la pieza (las placas del archivo no se pegan)
    const packed = !!base.packed;
    parts.packed = packed; // el visor lo usa para no pintar caras de corte
    allParts.packed = packed;
    const uniones = state.model.multi || packed ? 0 : Math.max(0, parts.length - 1);
    if (uniones) addExtra("ensamble", `Ensamble: ${uniones} ${uniones === 1 ? "unión" : "uniones"} (pegado y lijado)`, uniones * K.min_ensamble * q, uniones * K.insumos_ensamble * q);
    // cambios de color: dentro de cada placa (AMS) y entre placas que arrancan con otro filamento
    const M = C.multicolor;
    // Las placas del mismo material se imprimen seguidas; el cambio de un material a otro se cobra aparte.
    const grupos = Object.keys(C.materiales).map((k) => ({ k, parts: parts.filter((p) => p.mat === k) })).filter((gr) => gr.parts.length);
    for (const gr of grupos) {
      gr.colores = [...new Set(gr.parts.flatMap((p) => [...p.r.pieces.map((pc) => pc.colorIdx), ...p.r.paintColors]))];
      gr.dentro = gr.parts.reduce((a, p) => a + p.r.cambios, 0) * q;
      gr.entre = gr.parts.slice(1).filter((p, i) => p.r.first !== gr.parts[i].r.last).length * q;
      gr.grams = gr.parts.reduce((a, p) => a + p.r.grams, 0);
      gr.filamento = gr.parts.reduce((a, p) => a + p.r.filamento, 0);
    }
    const coloresUsados = grupos.reduce((a, gr) => a + gr.colores.length, 0); // filamentos distintos del pedido
    const dentro = grupos.reduce((a, gr) => a + gr.dentro, 0), entre = grupos.reduce((a, gr) => a + gr.entre, 0);
    const cambiosColor = dentro + entre;
    const purgaG = cambiosColor * M.purga_g_por_cambio;
    const horasCambio = (cambiosColor * M.seg_por_cambio) / 3600;
    if (cambiosColor || coloresUsados > grupos.length) {
      const maquinaLuz = horasCambio * (machineHour() + (C.energia.potencia_w / 1000) * C.energia.precio_kwh);
      const purga = grupos.reduce((a, gr) => a + (((gr.dentro + gr.entre) * M.purga_g_por_cambio) / 1000) * priceKg(gr.k), 0);
      // tu tiempo: preparar cada carrete extra y, sin AMS, cambiar el filamento a mano entre placas
      const minutos = Math.max(0, coloresUsados - grupos.length) * M.min_por_color_extra + (M.ams ? 0 : entre * A.min_cambio_filamento);
      addExtra("color",
        `Cambios de color: ${cambiosColor} (${dentro} dentro de placas, ${entre} entre placas) · purga ${fmtG(purgaG)} · ${Math.round(horasCambio * 60)} min de máquina · ${coloresUsados} ${grupos.length > 1 ? "filamentos" : "colores"}`,
        minutos, purga + maquinaLuz);
    }
    // cada material adicional: descargar, purgar, cargar el otro y ajustar temperaturas
    if (grupos.length > 1) {
      const n = grupos.length - 1;
      addExtra("material", `Cambio de material: ${grupos.map((gr) => shortMat(gr.k)).join(" → ")}`, n * A.min_cambio_filamento,
        grupos.slice(1).reduce((a, gr) => a + (M.purga_g_por_cambio / 1000) * priceKg(gr.k), 0));
    }
    // pintura a mano según la superficie de la pieza
    const cm2 = parts.reduce((a, p) => a + p.area * s ** 2, 0) / 100;
    if (state.acabado === "pintado") {
      const n = A.pintura[state.pintura];
      const vis = cm2 * (A.pintura.area_visible || 1); // solo lo que se ve se pinta
      addExtra("pintura", `Pintura a mano ${n.nombre.toLowerCase()}: ${Math.round(vis * q)} cm² visibles`,
        ((n.min_fijos || 0) + (vis / 100) * n.min_por_100cm2) * q, (vis / 100) * n.insumos_por_100cm2 * q);
    }

    // letrero con iluminación LED: materiales + instalación
    if (state.led.on) {
      const L = C.led, tipo = L.tipos.find((t) => t.id === state.led.tipo) || L.tipos[0];
      const m = ledMeters();
      const materiales = (m * tipo.precio_m + L.fuente + L.cable_conectores + tipo.extra) * q;
      const minutos = (L.min_instalacion + m * L.min_por_metro) * q;
      addExtra("led", `Iluminación LED · ${tipo.nombre.toLowerCase()}: ${dec(m)} m + fuente + instalación`, minutos, materiales, L.margen);
    }

    // tornillería, insertos e imanes: material + instalación
    const pz = persoInfo();
    if (pz) {
      const Z = C.personalizacion, M2 = C.multicolor;
      const purga = pz.color ? ((Z.cambios_color * M2.purga_g_por_cambio) / 1000) * priceKg(state.mat) * q : 0;
      const maq = pz.color ? ((Z.cambios_color * M2.seg_por_cambio) / 3600) * (machineHour() + (C.energia.potencia_w / 1000) * C.energia.precio_kwh) * q : 0;
      addExtra("perso", `Personalizado: «${pz.texto}»${pz.color ? " en otro color" : ""}${pz.largo ? " · desde" : ""}`,
        pz.min + (pz.color ? Z.min_color : 0), purga + maq);
    }

    const hw = hardwareList();
    if (hw.length) {
      const H = C.herrajes;
      const materiales = hw.reduce((a, it) => a + it.n * it.precio, 0) * q;
      const minutos = hw.reduce((a, it) => a + it.n * it.min, 0) * q;
      addExtra("herrajes", `Tornillería: ${hw.map((it) => `${it.n} × ${it.nombre.charAt(0).toLowerCase() + it.nombre.slice(1)}`).join(", ")}`, minutos, materiales, H.margen);
    }

    // embalaje según la medida más larga de la pieza armada
    if (C.embalaje) {
      const largoCm = Math.max(state.model.size.x, state.model.size.y, state.model.size.z) * s / 10;
      const E = C.embalaje, caja = E.tamanos.find((t) => largoCm <= t.hasta_cm) || E.tamanos[E.tamanos.length - 1];
      state.caja = { ...caja, idx: E.tamanos.indexOf(caja) };
      addExtra("embalaje", `Embalaje: ${caja.nombre.charAt(0).toLowerCase() + caja.nombre.slice(1)} + protección${q > 1 ? ` (${q} unidades)` : ""}`,
        caja.min * q, caja.precio * q, E.margen);

      // presentación opcional: para regalo (insumos) o exhibidor impreso en PLA (como una impresión más)
      const pr = E.presentacion && E.presentacion[state.presentacion], i = state.caja.idx, uds = q > 1 ? ` (${q} unidades)` : "";
      if (pr && !pr.impresa) addExtra("presentacion", `Presentación para regalo${uds}`, pr.min * q, pr.costo[i] * q, E.margen);
      if (pr && pr.impresa) {
        const g = pr.gramos[i], horas = g / E.gramos_hora;
        const imp = (g / 1000) * priceKg(state.mat) + horas * (machineHour() + (C.energia.potencia_w / 1000) * C.energia.precio_kwh);
        // el diseño se hace una vez; cada unidad extra solo se prepara e imprime
        addExtra("exhibidor", `${pr.nombre} (~${g} g · ${fmtTime(horas)})${state.presentacion === "caja" ? " · desde" : ""}${uds}`,
          pr.min + 5 * (q - 1), imp * q);
      }
    }

    // envío al costo (sin margen): domicilio en Bogotá por tamaño de caja o transportadora por peso
    const ship = shippingCost(parts.reduce((a, p) => a + p.r.grams, 0), q);
    // diseño propio HHH3D: tu pago por el diseño en cada unidad (todo es ganancia)
    const dis = state.model.design;
    if (dis && dis.valor_diseno) {
      const v = dis.valor_diseno * q;
      extras.push({ key: "diseno", label: `Diseño HHH3D: ${dis.nombre}${q > 1 ? ` (${q} unidades)` : ""}`, minutos: 0, insumos: 0, costo: 0, margen: v, precio: roundTo(v, K.redondeo) });
    }
    if (ship) extras.push({ key: "envio", label: ship.label, minutos: 0, insumos: ship.valor, costo: ship.valor, margen: 0, precio: roundTo(ship.valor, K.redondeo) });

    const sum = (f) => parts.reduce((a, p) => a + f(p), 0);
    const bruto = sum((p) => p.precio) + extras.reduce((a, e) => a + e.precio, 0);
    // el pedido mínimo aplica a la producción; el envío se suma aparte
    const envioPrecio = ship ? roundTo(ship.valor, K.redondeo) : 0;
    const total = Math.max(bruto - envioPrecio, roundTo(K.pedido_minimo, K.redondeo)) + envioPrecio;

    const t = (k) => sum((p) => p.r[k]) * q;
    const grams = sum((p) => p.r.grams), hours = sum((p) => p.r.hours);
    const exMin = extras.reduce((a, e) => a + e.minutos, 0);
    const exIns = extras.reduce((a, e) => a + e.insumos, 0);
    const manoObra = t("manoObra") + hourCost(exMin);
    const margen = t("margen") + extras.reduce((a, e) => a + e.margen, 0);
    const exactos = t("filamento") + t("energia") + t("maquina") + manoObra + exIns + t("riesgo") + margen;
    const pct = (x) => `${Math.round(x * 100)}%`;
    const colorTxt = (gr) => {
      const c = C.materiales[gr.k].colores[gr.colores[0]];
      return gr.colores.length > 1 ? ` · ${gr.colores.length} colores` : c.recargo ? ` (+${pct(c.recargo)} color)` : "";
    };
    // "PLA – Rojo", "PLA – multicolor (3 colores)" o "PLA – Rojo + TPU – Negro"
    const materialTxt = grupos.map((gr) => `${C.materiales[gr.k].nombre} – ${gr.colores.length > 1 ? `multicolor (${gr.colores.length} colores)`
      : C.materiales[gr.k].colores[gr.colores[0]].nombre}`).join(" + ");
    return {
      parts, allParts, extras, uniones, packed, total, s, cm2, costoProd: exactos - margen,
      // desglose del pedido completo (todas las unidades) para la hoja de control
      desglose: { filamento: t("filamento"), kwh: t("kwh"), energia: t("energia"), maquina: t("maquina"),
        minutos: t("minutos") + exMin, manoObra, insumos: exIns - (ship ? ship.valor : 0), reserva: t("riesgo"), margen,
        envio: ship ? ship.valor : 0 }, minimo: total - bruto, colores: coloresUsados, materiales: grupos.length, materialTxt,
      cambiosColor, purgaG, horasCambio,
      grams, meters: sum((p) => p.r.meters), hours: hours + horasCambio / q, layers: sum((p) => p.r.layers),
      lines: [
        ...grupos.map((gr) => [`Filamento ${C.materiales[gr.k].nombre} · ${fmtG(gr.grams * q)} a ${cop(priceKg(gr.k))}/kg${colorTxt(gr)}`, gr.filamento * q]),
        [`Energía · ${dec(t("kwh"), 2)} kWh a ${cop(C.energia.precio_kwh)}/kWh`, t("energia")],
        [`Máquina (desgaste y mantenimiento) · ${fmtTime(hours * q)} a ${cop(machineHour())}/h`, t("maquina")],
        [`Mano de obra · ${Math.round(t("minutos") + exMin)} min a ${cop(K.mano_obra_hora)}/h`, manoObra],
        ...(exIns ? [["Insumos (embalaje, LED, herrajes, pintura, purga…)", exIns]] : []),
        [`Reserva por impresiones fallidas · ${pct(K.margen_fallos)}`, t("riesgo")],
        [`Margen del taller · ${pct(K.margen_ganancia)}${state.led.on ? ` (materiales LED ${pct(C.led.margen)})` : ""}`, margen],
        [total > bruto ? "Ajuste a pedido mínimo y redondeo" : "Redondeo", total - exactos],
      ],
    };
  }

  const fmtTime = (h) => {
    const t = Math.max(1, Math.round(h * 60));
    return t < 60 ? `${t} min` : `${Math.floor(t / 60)} h ${String(t % 60).padStart(2, "0")} min`;
  };
  const fmtG = (g) => `${dec(g, g < 10 ? 1 : 0)} g`;

  function renderBadge(r) {
    const [vx, vy, vz] = C.maquina.volumen_mm;
    let status = "";
    const de = r && r.allParts.length > r.parts.length ? ` · imprimes ${r.parts.length}` : "";
    if (r && r.packed) status = `<span class="split">▦ Piezas repartidas en ${r.allParts.length} placas${de}</span>`;
    else if (r && state.model.multi) status = `<span class="split">▦ ${state.model.auto ? "Organizado en" : "Archivo con"} ${r.allParts.length} placas${de}</span>`;
    else if (r && r.parts.length > 1) status = `<span class="split">✂ Dividido en ${r.parts.length} placas</span>`;
    else if (r) status = `<span class="ok">✓ Cabe en la impresora</span>`;
    $("#badge").innerHTML =
      `<b>${C.maquina.nombre.toUpperCase()}</b>` +
      `<span>Boquilla Ø ${dec(state.nozzle)} mm · capa ${dec(layerHeight())} mm</span>` +
      `<span>Área ${vx}×${vy}×${vz} mm · ${C.maquina.temp_max_boquilla} °C</span>` + status;
  }

  function update() {
    paintViews();
    $("#nozzle-name").textContent = `Ø ${dec(state.nozzle)} mm`;
    const res = $("#result");
    if (!state.model) {
      renderBadge(null);
      res.classList.add("empty");
      $("#wa-btn").removeAttribute("href");
      return;
    }
    res.classList.remove("empty");
    const r = calculate();
    state.lastParts = r.allParts;
    const s = r.s, sz = state.model.size, q = state.qty;
    const split = r.allParts.length > 1;
    renderView(r.allParts, s);
    renderPaint();
    // placas quitadas: se ven transparentes
    (viewer.partMats || []).forEach((mats, i) => mats.forEach((mt) => {
      const off = !!(r.allParts[i] && r.allParts[i].off);
      mt.transparent = off;
      mt.opacity = off ? 0.15 : 1;
      mt.depthWrite = !off;
      mt.needsUpdate = true;
    }));
    (viewer.plateViews || []).forEach((v, i) => {
      const off = !!(r.allParts[i] && r.allParts[i].off);
      // el interior oscuro (cara trasera) taparía la transparencia
      v.sub.traverse((o) => { if (o.isMesh && [].concat(o.material)[0].side === THREE.BackSide) o.visible = !off; });
    });
    if (split !== !!viewer.wasSplit) fitCamera();
    viewer.wasSplit = split;
    renderBadge(r);

    // gramos de soporte que pide la forma (por unidad), aunque el cliente no los haya marcado
    const need = supportNeed(r.parts);
    $("#sup-g").textContent = need < 1 ? "Esta pieza no necesita soportes."
      : `Esta pieza necesita ~${fmtG(need)} de soporte por unidad (lo naranja en el visor). Se activan solos y se cobra solo eso.`;

    const dims = [sz.x * s, sz.z * s, sz.y * s];
    $("#dims").textContent = (state.model.multi ? `${r.allParts.length} placas · hasta ` : "") +
      `${fmtDims(dims)} (${dims.map((d) => Math.round(d)).join(" × ")} mm)`;
    $("#dims").title = "Ancho × fondo × alto";

    const [vx, vy, vz] = C.maquina.volumen_mm;
    // materiales con tamaño máximo (ASA): se revisa la pieza de cada placa
    const ladoCm = (p) => (split ? Math.max(...(p.r.pieces.every((pc) => pc.dims.some(Boolean)) ? p.r.pieces.flatMap((pc) => pc.dims)
      : [(p.b.x1 - p.b.x0) * s, (p.b.z1 - p.b.z0) * s, p.h * s])) : Math.max(...dims)) / 10;
    const grande = r.parts.find((p) => C.materiales[p.mat].max_cm && ladoCm(p) > C.materiales[p.mat].max_cm);
    const sobreAms = C.multicolor.ams ? r.parts.filter((p) => p.r.colors > C.multicolor.max_colores) : [];
    if (grande) {
      showWarn(`⚠ ${split ? `La pieza de la placa ${grande.label}` : "Tu pieza"} mide ${cm(ladoCm(grande) * 10)} cm. ${C.materiales[grande.mat].nota} Elige otro material (PETG resiste exteriores) o reduce el tamaño.`);
    } else if (sobreAms.length) {
      const n = sobreAms.map((p) => p.label || r.parts.indexOf(p) + 1).join(", ");
      showWarn(`⚠ La placa ${n} tiene más de ${C.multicolor.max_colores} colores y el AMS lite solo carga ${C.multicolor.max_colores}. Usa máximo ${C.multicolor.max_colores} colores por placa.`);
    } else if (state.fit === "ajustar" && maxScale() < 100) {
      showWarn(`Tu modelo es más grande que la ${C.maquina.nombre} (${vx}×${vy}×${vz} mm), así que lo ajustamos al ${maxScale()}%. Para tenerlo a tamaño real elige "Dividir en placas".`);
    } else if (state.model.multi) {
      showWarn(state.multi && !state.agrupar && state.multi.stl.length > 1
        ? `Cargaste ${state.multi.stl.length + state.multi.mf.length > state.multi.stl.length ? "varios archivos" : `${state.multi.stl.length} archivos`}: cada STL va en su propia placa (${r.parts.length} en total). Si son piezas pequeñas, "Acomodar juntas" las reparte en menos placas y sale más económico.`
        : state.model.auto
        ? `Acomodamos tus piezas enteras (sin cortarlas) en ${r.parts.length} placas de la ${C.maquina.nombre}.`
        : `Tu archivo ya viene en ${r.parts.length} placas: cada una se imprime por separado y aquí ves el precio de cada una.`);
    } else if (r.packed) {
      showWarn(`Tus ${state.model.pieces.length} piezas no caben juntas en la ${C.maquina.nombre}: las repartimos enteras, sin cortarlas, en ${r.parts.length} placas.`);
    } else if (split) {
      showWarn(`A este tamaño no cabe en la ${C.maquina.nombre}: se imprime en ${r.parts.length} placas que luego se pegan. Las caras verdes son los cortes.`);
    } else if (state.model.volume < 1) {
      showWarn("El modelo parece no estar cerrado; el cálculo puede ser inexacto.");
    } else showWarn("");

    // piezas de pared delgada (lámparas, cáscaras): casi todo es pared sólida
    const interior = r.parts.reduce((a, p) => a + p.r.interior, 0), volumen = r.parts.reduce((a, p) => a + p.r.volumen, 0);
    const thin = volumen > 0 && interior / volumen < 0.1;
    $("#infill-hint").hidden = !thin;
    if (thin) $("#infill-hint").textContent = `Esta pieza es de pared delgada: el ${Math.round((1 - interior / volumen) * 100)} % del material es pared sólida, así que el relleno casi no cambia su precio.`;
    $("#r-weight").textContent = fmtG(r.grams * q);
    $("#r-time").textContent = fmtTime(r.hours * q);
    $("#r-length").textContent = `${dec(r.meters * q, 1)} m`;
    $("#r-total").textContent = money(r.total);
    const usd = dec(r.total / state.trm, 2);
    const fecha = state.trmFecha ? ` del ${state.trmFecha}` : "";
    const trmTxt = TALLER ? ` · TRM ${cop(state.trm)}${fecha}` : "";
    $("#r-fx").textContent = state.currency === "USD" ? `≈ ${cop(r.total)} COP${trmTxt}` : `≈ US$ ${usd}${trmTxt}`;
    let unit = `${Math.round(r.layers)} capas de ${dec(layerHeight())} mm`;
    if (split) unit = r.uniones ? `${r.parts.length} placas + ${r.uniones} ${r.uniones === 1 ? "unión" : "uniones"}` : `${r.parts.length} placas`;
    if (q > 1) unit = `${money(r.total / q)} c/u · ${q} unidades`;
    $("#r-unit").textContent = unit;
    const dias = deliveryDays(r.hours * q);
    state.eta = { dias, fecha: addWorkdays(dias) };
    $("#r-eta").innerHTML = `🗓 Entrega estimada: <b>${dias} ${dias === 1 ? "día hábil" : "días hábiles"}</b> (${fmtDay(state.eta.fecha)})` +
      (queue.ok && queue.horas ? ` · incluye ${Math.round(queue.horas)} h de pedidos en cola` : "");
    const li = ([k, v], cls = "") => `<li class="${cls}"><span>${k}</span><span>${money(v)}</span></li>`;
    const costLines = r.lines.filter(([k]) => !/^Margen|^Redondeo|^Ajuste/.test(k));
    const margen = r.lines.find(([k]) => /^Margen/.test(k));
    const ajuste = r.lines.find(([k]) => /^Redondeo|^Ajuste/.test(k));
    const costo = costLines.reduce((a, [, v]) => a + v, 0);
    $("#r-breakdown").innerHTML = costLines.map((l) => li(l)).join("") +
      li(["= Costo de producción", costo], "sum") +
      li([`+ ${margen[0]}`, margen[1]], "margin") +
      (Math.abs(ajuste[1]) >= 1 ? li([`+ ${ajuste[0]}`, ajuste[1]]) : "") +
      li(["= Precio al cliente", r.total], "sum total") +
      `<li class="meta"><span>TRM usada · luz estrato ${C.energia.estrato || ""}</span><span>${cop(state.trm)} · ${cop(C.energia.precio_kwh)}/kWh</span></li>`;

    const multi = state.acabado === "multi";
    const mode = $("#r-mode");
    mode.textContent = r.materiales > 1 ? `${r.materiales} materiales · ${r.colores} filamentos` : r.colores > 1 ? `multicolor · ${r.colores} colores` : state.acabado === "pintado" ? "un color + pintado a mano" : "un solo color";
    mode.className = "mode-tag" + (r.colores > 1 ? " multi" : "");
    $("#paint-hint").hidden = !multi;
    viewer.el.classList.toggle("painting", multi);

    $("#mat-plates").hidden = !split;
    const plates = $("#plates");
    const hasPieces = r.parts.some((p) => p.r.pieces.length > 1);
    const showList = split || r.extras.length > 0 || (multi && (hasPieces || split));
    plates.hidden = !showList;
    if (showList) {
      const options = (sel, i) => colorsOf(i).map((c, k) =>
        `<option value="${k}" ${k === sel ? "selected" : ""} ${c.agotado ? "disabled" : ""}>${esc(c.nombre)}${c.recargo ? ` (+${Math.round(c.recargo * 100)}%)` : ""}${c.agotado ? " · agotado" : ""}</option>`).join("");
      const matOptions = (sel) => Object.keys(C.materiales).map((k) =>
        `<option value="${k}" ${k === sel ? "selected" : ""} ${matAgotado(k) ? "disabled" : ""}>${esc(shortMat(k))}${matAgotado(k) ? " · agotado" : ""}</option>`).join("");
      // en multicolor, una placa con varias piezas tiene un selector de color por pieza
      const porPieza = (p) => multi && p.r.pieces.length > 1 && !oneFilament(p.mat);
      // material y color de cada placa
      const picker = (i, p) => `
          <div class="plate-pick">
            <label>Material<select class="plate-mat" data-plate="${i}" aria-label="Material de la placa ${p.label || i + 1}">${matOptions(p.mat)}</select></label>
            ${porPieza(p) ? "" : `<label>Color<span class="plate-col"><span class="dot" style="background:${p.r.color.hex}"></span><select class="plate-color" data-plate="${i}" aria-label="Color de la placa ${p.label || i + 1}">${options(p.r.pieces[0].colorIdx, i)}</select></span></label>`}
          </div>`;
      const piecesBlock = (i, p) => !porPieza(p) ? "" : `
        <div class="pieces">
          ${p.r.pieces.map((pc, j) => `
          <label class="piece">
            <span class="dot" style="background:${pc.color.hex}"></span>
            <span class="pname" title="${pc.name} · ancho × fondo × alto">${pc.name || `Pieza ${j + 1}`} · ${fmtDims(pc.dims)} · ${fmtG(pc.grams * q)}</span>
            <select class="piece-color" data-key="${i}:${j}" aria-label="Color de ${pc.name || `la pieza ${j + 1}`}">${options(pc.colorIdx, i)}</select>
          </label>`).join("")}
        </div>`;
      const colorInfo = (p) => p.r.cambios ? ` · ${p.r.colors} colores, ${p.r.cambios} cambios (purga ${fmtG(p.r.purgaG * q)})` : "";
      // nombre de lo que va en la placa, para reconocer p. ej. las llantas
      const plateName = (p) => {
        const names = [...new Set(p.r.pieces.map((pc) => pc.name).filter(Boolean))];
        return names.length ? `<strong class="plate-name" title="${esc(names.join(", "))}">${esc(names[0])}${names.length > 1 ? ` y ${names.length - 1} más` : ""}</strong>` : "";
      };
      const rows = split ? r.allParts.map((p, i) => `
        <div class="plate${viewer.focus === i ? " active" : ""}${p.off ? " off" : ""}" data-focus="${i}">
          <i style="${p.r.colors === 1 ? `background:${p.r.color.hex};color:${contrast(p.r.color.hex)}` : ""}">${p.label || i + 1}</i>
          <div>${plateName(p)}<span>${fmtDims([(p.b.x1 - p.b.x0) * s, (p.b.z1 - p.b.z0) * s, p.h * s])} · ${fmtG(p.r.grams * q)} · ${fmtTime(p.r.hours * q)} · ${Math.round(p.r.layers)} capas${colorInfo(p)}</span>
            <small class="pcost taller-only">Filamento ${money(p.r.filamento * q)} · Luz ${money(p.r.energia * q)} · Máquina ${money(p.r.maquina * q)} · Mano de obra ${money(p.r.manoObra * q)} · Reserva ${money(p.r.riesgo * q)} · Margen ${money(p.r.margen * q)}</small>${p.off ? "" : picker(i, p)}</div>
          <div class="plate-end"><b>${p.off ? "—" : money(p.precio)}</b>
            <label class="toggle mini" title="Incluir en el pedido"><input type="checkbox" class="plate-on" data-plate="${i}" ${p.off ? "" : "checked"} ${!p.off && r.parts.length === 1 ? "disabled" : ""}><span></span></label></div></div>
          ${p.off ? "" : piecesBlock(i, p)}`).join("")
        : piecesBlock(0, r.parts[0]).replace('<div class="pieces">', `<div class="pieces"><h5>Color de cada pieza${colorInfo(r.parts[0])}</h5>`);
      const extras = r.extras.map((e) => `
        <div class="plate extra ${e.key}"><i>${{ color: "◐", material: "⇄", led: "💡", herrajes: "🔩", embalaje: "📦", presentacion: "🎁", exhibidor: "🏛", diseno: "✏", perso: "✍", envio: "🚚" }[e.key] || "+"}</i><div><span>${e.label}</span></div><b>${money(e.precio)}</b></div>`).join("");
      const minimo = r.minimo > 0 ? `
        <div class="plate extra"><i>$</i><div><span>Ajuste a pedido mínimo</span></div><b>${money(r.minimo)}</b></div>` : "";
      const offN = r.allParts.length - r.parts.length;
      const head = split ? `Precio por placa${offN ? ` · imprimes ${r.parts.length} de ${r.allParts.length}` : ""}` : multi ? "Multicolor" : "Servicios adicionales";
      plates.innerHTML = `<h4>${head}</h4>` + (split ? `<p class="hint plates-hint">Elige el material y el color de cada placa (por ejemplo, las llantas en TPU). Desactiva las que no quieras imprimir.${
        ownPlates() ? ` <button type="button" class="link plates-same">Usar ${esc(shortMat(state.mat))} y el mismo color en todas</button>` : ""}</p>` : "") + rows + extras + minimo;
    }

    const lines = [
      `¡Hola, ${C.negocio.nombre}! Quiero cotizar esta impresión:`,
      `• Archivo: ${state.model.name}`,
      `• Material: ${r.materialTxt}` +
        (state.acabado === "pintado" ? ` · pintado a mano (${C.acabados.pintura[state.pintura].nombre.toLowerCase()})` : ""),
      `• Boquilla ${dec(state.nozzle)} mm · Calidad ${C.calidades[state.calidad].toLowerCase()} (${dec(layerHeight())} mm) · Relleno ${state.infill} % · Escala ${state.scale} %`,
      `• Medidas: ${$("#dims").textContent}`,
      `• Soportes: ${state.supports ? `sí, tipo árbol (~${fmtG(supportNeed(r.parts))} por unidad)` : "no"} · Borde de adherencia: ${state.brim ? "sí" : "no"} · Cantidad: ${q}`,
      `• Entrega estimada: ${state.eta.dias} días hábiles (${fmtDay(state.eta.fecha)})`,
    ];
    if (multi && r.parts.some((p) => p.r.paintColors.length)) lines.push("• Con detalles pintados con el pincel del visor (te envío una captura de cómo los quiero)");
    if (state.led.on) {
      const tipo = C.led.tipos.find((t) => t.id === state.led.tipo);
      lines.push(`• Letrero con LED ${tipo.nombre.toLowerCase()}: ${dec(ledMeters())} m de tira, fuente e instalación`);
    }
    const Pr = C.embalaje.presentacion;
    if (Pr[state.presentacion]) lines.push(`• Presentación: ${Pr[state.presentacion].nombre.toLowerCase()}`);
    const sh = shippingCost(r.grams, q);
    lines.push(`• Entrega: ${sh ? sh.label : "recojo en el taller"}${sh && state.envio.modo === "nacional" ? ` · + ${sh.dias} días de transporte` : ""}`);
    const pzMsg = persoInfo();
    if (pzMsg) lines.push(`• Personalizado: «${pzMsg.texto}»${pzMsg.color ? " (en otro color)" : ""}`);
    const hwMsg = hardwareList();
    if (hwMsg.length) lines.push(`• Tornillería: ${hwMsg.map((it) => `${it.n} × ${it.nombre.charAt(0).toLowerCase() + it.nombre.slice(1)}`).join(", ")}${q > 1 ? " (por unidad)" : ""}`);
    if (split) {
      r.parts.forEach((p, i) => {
        lines.push(`   – Placa ${p.label || i + 1}: ${fmtG(p.r.grams * q)}, ${fmtTime(p.r.hours * q)}` +
          (r.materiales > 1 ? `, ${shortMat(p.mat)}` : "") +
          (r.colores > 1 ? `, ${[...new Set(p.r.pieces.map((pc) => pc.color.nombre))].join("/")}` : "") + `, ${cop(p.precio)}`);
        // colores de cada pieza, debajo de su placa (solo si la placa mezcla colores)
        if (r.colores > 1 && p.r.colors > 1) p.r.pieces.forEach((pc) => lines.push(`      · ${pc.name}: ${pc.color.nombre}`));
      });
    }
    if (split && r.allParts.length > r.parts.length) {
      lines.push(`   (No incluye: ${r.allParts.filter((p) => p.off).map((p) => `placa ${p.label}`).join(", ")})`);
    }
    if (!split && r.colores > 1) r.parts[0].r.pieces.forEach((pc) => lines.push(`      · ${pc.name}: ${pc.color.nombre}`));
    r.extras.forEach((e) => lines.push(`   – ${e.label}: ${cop(e.precio)}`));
    lines.push(`• Estimado web: ${cop(r.total)}${state.currency === "USD" ? ` (≈ ${money(r.total)})` : ""} (${fmtTime(r.hours * q)})`,
      `Adjunto la ficha con la imagen de cada placa.`);
    state.lastQuote = r;
    state.waText = lines.join("\n");
    $("#wa-btn").href = `https://wa.me/${C.negocio.whatsapp}?text=${encodeURIComponent(state.waText)}`;
  }

  /* ---------------- controles del formulario ---------------- */
  function chip(label, active, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip" + (active ? " active" : "");
    b.textContent = label;
    b.onclick = onClick;
    return b;
  }

  function renderMaterials() {
    const box = $("#mat-chips");
    box.replaceChildren(...Object.entries(C.materiales).map(([k, m]) => {
      const out = matAgotado(k);
      const b = chip(m.nombre + (out ? " · agotado" : ""), k === state.mat, () => {
        // las placas con material propio lo conservan; las demás pasan al nuevo
        Object.keys(state.plateColors).forEach((i) => { if (!state.plateMat[i]) delete state.plateColors[i]; });
        Object.keys(state.plateMat).forEach((i) => { if (state.plateMat[i] === k) delete state.plateMat[i]; });
        state.mat = k; state.color = state.baseColor = firstColor(k); state.pieceColors = {}; renderMaterials(); update();
      });
      b.disabled = out;
      return b;
    }));
    const md = C.materiales[state.mat];
    $("#mat-desc").textContent = md.desc + (md.nota ? ` ⚠ ${md.nota}` : "");
    renderSwatches();
  }

  function renderSwatches() {
    const cols = C.materiales[state.mat].colores;
    $("#swatches").replaceChildren(...cols.map((c, i) => {
      const s = document.createElement("button");
      s.type = "button";
      s.className = "swatch" + (i === state.color ? " active" : "");
      s.style.background = c.hex;
      // colores especiales: al pasar el mouse se explica por qué cuestan más
      s.dataset.tip = c.recargo
        ? `${c.nombre}: color especial, +${Math.round(c.recargo * 100)} %. Su filamento es más costoso que el de los colores convencionales.`
        : c.nombre;
      if (c.agotado) {
        s.dataset.tip = `${c.nombre}: agotado por ahora`;
        s.classList.add("out");
        s.disabled = true;
      }
      s.setAttribute("aria-label", s.dataset.tip);
      if (c.recargo) s.dataset.extra = "";
      s.onclick = () => {
        state.color = i;
        renderSwatches();
        update();
      };
      return s;
    }));
    const c = cols[state.color];
    const painting = state.acabado === "multi"; // en multicolor la paleta es siempre el pincel
    const all = $("#paint-all");
    all.hidden = !painting;
    all.textContent = `Pintar todas las piezas de ${c.nombre}`;
    $("#color-name").textContent = (painting ? "🖌 Pincel: " : "") + c.nombre + (c.recargo ? ` · +${Math.round(c.recargo * 100)}%` : "");
    renderBrush();
  }

  // Multicolor: pintar piezas enteras, o detalles (ojos, boca, letras) con un pincel
  function renderBrush() {
    const box = $("#brush-tools"), B = state.brush;
    box.hidden = state.acabado !== "multi";
    if (box.hidden) return;
    const tool = (k, label) => chip(label, B.tool === k, () => { B.tool = k; renderBrush(); });
    const size = document.createElement("label");
    size.className = "brush-size";
    size.hidden = B.tool === "pieza";
    size.innerHTML = `Tamaño <input type="range" min="1" max="15" step="0.5" value="${B.mm}"> <output>${dec(B.mm * 2)} mm</output>`;
    size.querySelector("input").oninput = (e) => { B.mm = +e.target.value; size.querySelector("output").textContent = `${dec(B.mm * 2)} mm`; };
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "chip";
    clear.textContent = "Quitar lo pintado";
    clear.onclick = () => { clearPaint(); update(); };
    box.replaceChildren(tool("pieza", "👆 Pieza entera"), tool("pincel", "🖌 Pincel"), tool("borrar", "🧽 Borrar"), size, clear);
    $("#paint-hint").textContent = B.tool === "pieza" ? "🖌 Elige un color y toca una pieza para pintarla"
      : B.tool === "pincel" ? "🖌 Arrastra sobre la pieza para pintar detalles · fuera de ella giras la cámara"
        : "🧽 Arrastra sobre lo pintado para borrarlo";
  }

  const FINISH = { uno: "Un color", multi: "Multicolor (por pieza)", pintado: "Pintado a mano" };
  function renderFinish() {
    $("#finish-chips").replaceChildren(...Object.entries(FINISH).map(([k, label]) =>
      chip(label, k === state.acabado, () => {
        // al pasar a multicolor, la paleta se vuelve pincel y las piezas conservan su color
        if (k === "multi" && state.acabado !== "multi") state.baseColor = state.color;
        state.acabado = k;
        renderFinish();
        renderSwatches();
        update();
      })
    ));
    const pc = $("#paint-chips");
    pc.hidden = state.acabado !== "pintado";
    pc.replaceChildren(...Object.entries(C.acabados.pintura).filter(([, n]) => typeof n === "object").map(([k, n]) =>
      chip(n.nombre, k === state.pintura, () => { state.pintura = k; renderFinish(); update(); })
    ));
    const desc = {
      uno: "Todo en el color elegido arriba, sin pintar. Si tu pedido tiene varias placas, abajo puedes cambiar el material y el color de cada una.",
      multi: C.multicolor.ams
        ? `Cada pieza en su filamento. Elige un color arriba y toca la pieza en el visor, o usa la lista. Varios colores en la misma placa usan el AMS lite (máx. ${C.multicolor.max_colores}): cada cambio suma purga y tiempo.`
        : "Cada pieza en su filamento. Sin AMS, cada color de una placa se imprime en una tanda aparte.",
      pintado: `${C.acabados.pintura[state.pintura].desc}. Se cobra según la superficie de la pieza; te recomendamos imprimir en blanco o gris.`,
    };
    $("#finish-desc").textContent = desc[state.acabado];
  }

  // metros de tira sugeridos: contorno de la pieza (ancho y fondo), redondeado a medio metro
  function suggestedMeters() {
    if (!state.model) return 1;
    const s = state.scale / 100, sz = state.model.size;
    return Math.max(0.5, Math.ceil(((2 * (sz.x + sz.z) * s) / 1000) * 2) / 2);
  }
  const ledMeters = () => state.led.metros ?? suggestedMeters();

  function renderLed() {
    $("#led-on").checked = state.led.on;
    $("#led-box").hidden = !state.led.on;
    $("#led-chips").replaceChildren(...C.led.tipos.map((t) =>
      chip(t.nombre, t.id === state.led.tipo, () => { state.led.tipo = t.id; renderLed(); update(); })
    ));
    $("#led-m").value = ledMeters();
    const tipo = C.led.tipos.find((t) => t.id === state.led.tipo);
    $("#led-hint").textContent = `${tipo.desc}. ` + (state.led.metros == null
      ? `Sugerimos ${suggestedMeters().toLocaleString("es-CO")} m según el contorno de tu pieza; ajústalo si lo necesitas.`
      : `Sugerido para tu pieza: ${suggestedMeters().toLocaleString("es-CO")} m.`) + " Incluye fuente, cableado e instalación.";
  }

  /* ---------------- envío ---------------- */
  // valor estimado del envío del pedido completo, o null si lo recoge en el taller
  function shippingCost(gramos, q) {
    const S = C.envio, m = state.envio.modo;
    if (!S || m === "taller") return null;
    const caja = state.caja || { idx: 1, lado_cm: 24 };
    if (m === "bogota") {
      const v = (S.domicilio_bogota[caja.idx] || S.domicilio_bogota[S.domicilio_bogota.length - 1]) * Math.ceil(q / 3); // hasta 3 cajas por viaje
      return { valor: v, label: "Domicilio en Bogotá (mensajería, estimado)", dias: "el mismo día" };
    }
    const z = S.zonas.find((x) => x.id === state.envio.zona) || S.zonas[0];
    const real = (gramos / 1000 + S.kg_embalaje) * q;
    const vol = (caja.lado_cm ** 3 / 5000) * q;
    const kg = Math.max(1, Math.ceil(Math.max(real, vol)));
    const valor = z.base_kg + (kg - 1) * z.kg_extra;
    return { valor, kg, dias: z.dias, label: `Envío nacional · ${z.nombre.toLowerCase()} · ${kg} kg cobrables (estimado)` };
  }

  /* ---------------- personalizar con nombre o mensaje ---------------- */
  // null si no aplica; si no, el texto y el tipo (corto o largo) con sus minutos de diseño
  function persoInfo() {
    const Z = C.personalizacion, p = state.perso;
    if (!Z || !p.on) return null;
    const texto = p.texto.trim().replace(/[«»]/g, "").slice(0, Z.max);
    if (!texto) return null;
    const largo = texto.length > Z.corto_max;
    return { texto, largo, color: p.color, min: largo ? Z.min_largo : Z.min_corto };
  }

  function renderPerso() {
    const Z = C.personalizacion, p = state.perso;
    $("#perso-box").hidden = !p.on;
    const n = p.texto.trim().length;
    $("#perso-hint").textContent = !n ? `Escribe el nombre o mensaje (hasta ${Z.max} caracteres).`
      : n > Z.corto_max ? `Mensaje largo (${n} caracteres): el valor es un desde y te confirmamos el diseño por WhatsApp.`
        : `Nombre o texto corto (${n} de ${Z.corto_max} caracteres).`;
  }

  /* ---------------- presentación ---------------- */
  function renderPresentation() {
    const Pr = C.embalaje.presentacion;
    const ops = { estandar: "Estándar", regalo: "🎁 Para regalo", base: "🏛 Base exhibidora", caja: "⭐ Caja exhibidora" };
    $("#pres-chips").replaceChildren(...Object.entries(ops).map(([k, t]) =>
      chip(t, k === state.presentacion, () => { state.presentacion = k; renderPresentation(); update(); })));
    $("#pres-hint").textContent = state.presentacion === "estandar"
      ? "Caja con protección (plástico burbuja o papel). Ya está incluida en el precio."
      : Pr[state.presentacion].desc;
  }

  function renderShipping() {
    const S = C.envio;
    const modos = { taller: "Recojo en el taller", bogota: "Domicilio en Bogotá", nacional: "Envío nacional" };
    $("#ship-chips").replaceChildren(...Object.entries(modos).map(([k, t]) =>
      chip(t, k === state.envio.modo, () => { state.envio.modo = k; renderShipping(); update(); })));
    const zc = $("#zone-chips");
    zc.hidden = state.envio.modo !== "nacional";
    zc.replaceChildren(...S.zonas.map((z) =>
      chip(z.nombre, z.id === state.envio.zona, () => { state.envio.zona = z.id; renderShipping(); update(); })));
    const z = S.zonas.find((x) => x.id === state.envio.zona);
    $("#ship-hint").textContent = {
      taller: "Sin costo. Te avisamos por WhatsApp cuando esté listo para recoger.",
      bogota: "Mensajería en moto. Valor estimado según el tamaño de la caja; se confirma al despachar.",
      nacional: `${z.desc}. Llega en ${z.dias} días hábiles. Valor estimado por peso o tamaño de la caja; la transportadora lo confirma.`,
    }[state.envio.modo];
  }

  // herrajes elegidos con su cantidad
  function hardwareList() {
    if (!state.herrajes.on) return [];
    return C.herrajes.items.map((it) => ({ ...it, n: state.herrajes.qty[it.id] || 0 })).filter((it) => it.n > 0);
  }

  function renderHardware() {
    $("#hw-on").checked = state.herrajes.on;
    $("#hw-box").hidden = !state.herrajes.on;
    // un grupo desplegable por tipo; quedan abiertos los que tienen algo elegido o que abrió el cliente
    const grupos = [...new Set(C.herrajes.items.map((it) => it.grupo))];
    state.herrajes.open = state.herrajes.open || { [grupos[0]]: true };
    $("#hw-list").innerHTML = grupos.map((g) => {
      const items = C.herrajes.items.filter((it) => it.grupo === g);
      const n = items.reduce((a, it) => a + (state.herrajes.qty[it.id] || 0), 0);
      const open = state.herrajes.open[g] || n > 0;
      return `<details class="hw-group" data-group="${g}" ${open ? "open" : ""}>
        <summary>${g}${n ? `<b>${n}</b>` : ""}</summary>
        ${items.map((it) => `
        <div class="hw-row">
          <span>${it.nombre}<small>📏 ${it.medida}</small><small>${money(it.precio * (1 + C.herrajes.margen))} c/u + instalación</small></span>
          <div class="qty"><button type="button" data-hw="${it.id}" data-d="-1" aria-label="Menos">−</button><input type="number" min="0" max="200" value="${state.herrajes.qty[it.id] || 0}" data-hw-in="${it.id}" aria-label="Cantidad de ${it.nombre}"><button type="button" data-hw="${it.id}" data-d="1" aria-label="Más">+</button></div>
        </div>`).join("")}
      </details>`;
    }).join("");
  }

  function renderQualities() {
    $("#q-chips").replaceChildren(...C.calidades.map((nombre, i) =>
      chip(`${nombre} · ${dec(nozzle().capas[i])}`, i === state.calidad, () => { state.calidad = i; renderQualities(); update(); })
    ));
  }

  function renderNozzles() {
    $("#n-chips").replaceChildren(...C.boquillas.map((b) =>
      chip(`${dec(b.d)} mm`, b.d === state.nozzle, () => { state.nozzle = b.d; renderNozzles(); renderQualities(); update(); })
    ));
  }

  function initForm() {
    renderMaterials();
    renderFinish();
    renderLed();
    renderHardware();
    renderShipping();
    renderPresentation();
    $("#hw-on").onchange = (e) => {
      state.herrajes.on = e.target.checked;
      // al activarlo sin cantidades, se sugieren 4 insertos (lo más común)
      if (state.herrajes.on && !Object.values(state.herrajes.qty).some(Boolean)) state.herrajes.qty.inserto = 4;
      renderHardware();
      update();
    };
    const setHw = (id, v) => { state.herrajes.qty[id] = Math.max(0, Math.min(200, Math.trunc(+v) || 0)); renderHardware(); update(); };
    $("#hw-list").addEventListener("click", (e) => {
      const b = e.target.closest("[data-hw]");
      if (b) setHw(b.dataset.hw, (state.herrajes.qty[b.dataset.hw] || 0) + +b.dataset.d);
    });
    $("#hw-list").addEventListener("toggle", (e) => {
      const d = e.target.closest("details[data-group]");
      if (d) state.herrajes.open[d.dataset.group] = d.open;
    }, true);
    $("#hw-list").addEventListener("change", (e) => {
      const i = e.target.closest("[data-hw-in]");
      if (i) setHw(i.dataset.hwIn, i.value);
    });
    $("#paint-all").onclick = () => {
      state.baseColor = state.color;
      state.pieceColors = {};
      state.plateColors = {};
      renderSwatches();
      update();
    };
    $("#led-on").onchange = (e) => { state.led.on = e.target.checked; renderLed(); update(); };
    const setLed = (v) => {
      state.led.metros = Math.max(0.5, Math.min(50, Math.round((+v || 0.5) * 2) / 2));
      renderLed();
      update();
    };
    $("#led-m").onchange = (e) => setLed(e.target.value);
    $("#led-minus").onclick = () => setLed(ledMeters() - 0.5);
    $("#led-plus").onclick = () => setLed(ledMeters() + 0.5);
    renderNozzles();
    renderQualities();

    // lista de placas: clic para enfocar en el visor; selector de color por placa
    $("#go-plates").onclick = () => $("#plates").scrollIntoView({ behavior: "smooth", block: "start" });
    $("#plates").addEventListener("click", (e) => {
      if (e.target.closest(".plates-same")) { resetPlates(); update(); return; }
      if (e.target.closest("select, label, input")) return;
      const row = e.target.closest(".plate[data-focus]");
      if (row) focusPlate(+row.dataset.focus === viewer.focus ? null : +row.dataset.focus);
    });
    $("#plates").addEventListener("change", (e) => {
      const on = e.target.closest(".plate-on");
      if (on) {
        const i = +on.dataset.plate;
        if (on.checked) state.offPlates.delete(i); else state.offPlates.add(i);
        update();
        return;
      }
      const pm = e.target.closest(".plate-mat"), pc = e.target.closest(".plate-color");
      if (pm) { setPlateMat(+pm.dataset.plate, pm.value); update(); return; }
      if (pc) {
        // en multicolor, el color de la placa reemplaza el que se le hubiera puesto a su pieza
        delete state.pieceColors[`${pc.dataset.plate}:0`];
        state.plateColors[pc.dataset.plate] = +pc.value;
        update();
        return;
      }
      const sel = e.target.closest(".piece-color");
      if (!sel) return;
      state.pieceColors[sel.dataset.key] = +sel.value;
      renderSwatches();
      update();
    });
    initPainting();
    // ?vacaciones o ?mantenimiento (solo en local o en el taller): ver la pantalla sin tocar la hoja
    if (TALLER || ["localhost", "127.0.0.1"].includes(location.hostname)) {
      const q = new URLSearchParams(location.search);
      if (q.has("vacaciones")) pantallaPixel("vacaciones", true);
      else if (q.has("mantenimiento")) pantallaPixel("mantenimiento", true);
    }
    // pedir por WhatsApp con la ficha ilustrada de la cotización
    $("#wa-btn").addEventListener("click", (e) => {
      if (!taller.recibe) { e.preventDefault(); return; }
      if (!state.lastQuote) return;
      e.preventDefault();
      let blob = null;
      try { blob = quoteImage(state.lastQuote); } catch (err) { console.error(err); }
      sendWhatsApp(state.waText, blob, `cotizacion-${slug(C.negocio.nombre)}.png`,
        { files: state.sourceFiles || [], order: buildOrder(state.lastQuote) });
    });
    $("#notes").oninput = (e) => { state.notes = e.target.value; };
    $("#pn-prev").onclick = () => stepPlate(-1);
    $("#pn-next").onclick = () => stepPlate(1);

    $("#infill").oninput = (e) => { state.infill = +e.target.value; $("#infill-out").textContent = state.infill + "%"; update(); };
    $("#scale").oninput = (e) => setScale(+e.target.value);
    $("#supports").onchange = (e) => { state.supports = e.target.checked; update(); };
    $("#brim").onchange = (e) => { state.brim = e.target.checked; update(); };
    $("#perso-on").onchange = (e) => { state.perso.on = e.target.checked; renderPerso(); update(); };
    $("#perso-text").oninput = (e) => { state.perso.texto = e.target.value; renderPerso(); update(); };
    $("#perso-color").onchange = (e) => { state.perso.color = e.target.checked; update(); };
    renderPerso();

    const qty = $("#qty");
    const setQty = (v) => { state.qty = Math.max(1, Math.min(500, v | 0 || 1)); qty.value = state.qty; update(); };
    qty.oninput = () => setQty(+qty.value);
    $("#qty-minus").onclick = () => setQty(state.qty - 1);
    $("#qty-plus").onclick = () => setQty(state.qty + 1);

    const dz = $("#dropzone");
    $("#file").onchange = (e) => { loadFiles([...e.target.files]); e.target.value = ""; };
    ["dragenter", "dragover"].forEach((ev) => viewer.el.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("over"); }));
    ["dragleave", "drop"].forEach((ev) => viewer.el.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("over"); }));
    viewer.el.addEventListener("drop", (e) => loadFiles([...e.dataTransfer.files]));

    $("#demo-btn").onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      showModel(new THREE.TorusKnotGeometry(22, 7, 220, 36), "ejemplo-nudo.stl", false);
    };
    $("#reset-btn").onclick = () => $("#file").click();
  }

  /* ---------------- catálogo ---------------- */
  function shapeGeometry(forma) {
    switch (forma) {
      case "knot": return new THREE.TorusKnotGeometry(1, 0.32, 200, 32);
      case "torus": return new THREE.TorusGeometry(1.1, 0.42, 48, 96);
      case "ico": return new THREE.IcosahedronGeometry(1.4, 0);
      case "box": return new THREE.BoxGeometry(1.8, 1.4, 1.8);
      case "cone": return new THREE.ConeGeometry(1.2, 2.2, 6, 1, true);
      case "cylinder": return new THREE.CylinderGeometry(1, 1, 1.8, 48);
      case "sphere": return new THREE.SphereGeometry(1.3, 48, 32);
      case "gear": {
        const shape = new THREE.Shape(), teeth = 14;
        for (let i = 0; i <= teeth * 4; i++) {
          const a = (i / (teeth * 4)) * Math.PI * 2;
          const r = i % 4 < 2 ? 1.45 : 1.15;
          i ? shape.lineTo(Math.cos(a) * r, Math.sin(a) * r) : shape.moveTo(Math.cos(a) * r, Math.sin(a) * r);
        }
        const hole = new THREE.Path();
        hole.absarc(0, 0, 0.4, 0, Math.PI * 2, true);
        shape.holes.push(hole);
        const g = new THREE.ExtrudeGeometry(shape, { depth: 0.5, bevelEnabled: true, bevelSize: 0.04, bevelThickness: 0.04 });
        g.center();
        return g;
      }
      default: return new THREE.DodecahedronGeometry(1.3);
    }
  }

  /* ---------------- compartir por WhatsApp con imagen ---------------- */
  // wa.me solo acepta texto. En celular se usa "Compartir" del sistema (adjunta la imagen);
  // en computador la imagen se copia al portapapeles para pegarla en el chat.
  function dataUrlToBlob(url) {
    const [head, body] = url.split(",");
    const bin = atob(body);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: head.match(/:(.*?);/)[1] });
  }

  function toPng(blob) {
    if (blob.type === "image/png") return Promise.resolve(blob);
    return createImageBitmap(blob).then((bmp) => {
      const cv = document.createElement("canvas");
      cv.width = bmp.width;
      cv.height = bmp.height;
      cv.getContext("2d").drawImage(bmp, 0, 0);
      return new Promise((res) => cv.toBlob(res, "image/png"));
    });
  }

  function toast(msg, ms = 6000) {
    const t = $("#toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, ms);
  }

  // blob: la imagen ya lista (Blob) o null. Debe llamarse directo desde el clic.
  // agrega el enlace del archivo y las observaciones del cliente al mensaje
  const composeText = (text, fileUrl) => {
    const n = (state.notes || "").trim();
    const c = state.client || {};
    const head = state.orderId ? `Pedido ${state.orderId}${c.nombre ? ` · ${c.nombre}` : ""}\n` : "";
    const a = state.envio && state.envio.modo !== "taller" ? (state.client || {}) : {};
    const dir = a.direccion ? `\n• Enviar a: ${a.direccion}, ${a.ciudad || ""}${a.indicaciones ? ` (${a.indicaciones})` : ""}` : "";
    return head + text + dir + (fileUrl ? `\n• Archivo para imprimir: ${fileUrl}` : "") + (n ? `\n• Observaciones: ${n}` : "");
  };
  const waLink = (text, fileUrl) => `https://wa.me/${C.negocio.whatsapp}?text=${encodeURIComponent(composeText(text, fileUrl))}`;

  /* ---- subida del archivo del cliente a tu Google Drive (ver apps-script/Code.gs) ---- */
  const toBase64 = (u8) => new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(",")[1]);
    r.onerror = rej;
    r.readAsDataURL(new Blob([u8]));
  });

  function zipOrder(files, resumen) {
    return Promise.all(files.map((f) => f.arrayBuffer().then((b) => [f.name, new Uint8Array(b)])))
      .then((entries) => new Promise((res, rej) => {
        const z = {};
        // el 3MF ya viene comprimido: se guarda tal cual; el STL sí se comprime
        for (const [name, u8] of entries) z[name] = [u8, { level: /\.3mf$/i.test(name) ? 0 : 6 }];
        z["pedido.txt"] = [new TextEncoder().encode(resumen), { level: 6 }];
        fflate.zip(z, (err, data) => (err ? rej(err) : res(data)));
      }));
  }

  // Petición "simple" (texto plano, sin medir progreso): Apps Script no responde las
  // consultas previas de CORS, así que no se puede usar nada que las provoque.
  function postUpload(payload) {
    return fetch(C.subida.url, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(payload) })
      .then((r) => r.json())
      .then((d) => (d.ok ? d.url : Promise.reject(new Error(d.error || "error"))));
  }

  const uploads = new Map(); // mismos archivos → mismo enlace (no se suben dos veces)
  function uploadOrder(files, resumen, onProgress) {
    const key = files.map((f) => `${f.name}:${f.size}:${f.lastModified}`).join("|");
    if (uploads.has(key)) return uploads.get(key);
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
    const base = slug(state.model ? state.model.name.replace(/\.[^.]+$/, "") : "pedido") || "pedido";
    const job = zipOrder(files, resumen).then((zip) => {
      if (zip.length > (C.subida.max_mb || 30) * 1048576) throw Object.assign(new Error("grande"), { big: true });
      return toBase64(zip);
    }).then((data) => { onProgress(); return postUpload({ tipo: "archivo", name: `${stamp}-${base}.zip`, data, resumen }); });
    job.catch(() => uploads.delete(key)); // si falla, se puede reintentar
    uploads.set(key, job);
    return job;
  }

  // blob: imagen de la cotización (o null). opts.files: archivos del cliente para subir.
  /* ---------------- cola del taller y tiempo de entrega ---------------- */
  const queue = { ok: false, horas: 0, cola: [], entregados14: 0 };

  // días hábiles hasta entregar un pedido de "horas" de impresión, contando la cola actual
  function deliveryDays(horas) {
    const P = C.produccion;
    const total = (queue.horas + horas) * (1 + P.margen_fallas);
    const caja = (C.embalaje.presentacion[state.presentacion] || {}).dias || 0; // diseño de la caja exhibidora
    return Math.max(1, Math.ceil(total / P.horas_por_dia)) + P.dias_extra + caja + diasHastaInicio();
  }
  const addWorkdays = (n) => {
    const d = new Date();
    while (n > 0) { d.setDate(d.getDate() + 1); if (d.getDay() !== 0) n--; } // domingo no se entrega
    return d;
  };
  const fmtDay = (d) => d.toLocaleDateString("es-CO", { weekday: "long", day: "numeric", month: "long" });

  // Apps Script a veces responde 503 unos segundos (p. ej. al publicar una versión): se reintenta
  function fetchScript(query, intentos = 3) {
    return fetch(`${C.subida.url}?${query}&t=${Date.now()}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status))))
      .catch((e) => (intentos > 1
        ? new Promise((res) => setTimeout(res, 1500)).then(() => fetchScript(query, intentos - 1))
        : Promise.reject(e)));
  }

  function loadQueue() {
    if (!C.subida || !C.subida.url) return Promise.resolve();
    return fetchScript("cola=1").then((d) => {
      if (!d.ok) return;
      Object.assign(queue, { ok: true, horas: d.horasPendientes || 0, cola: d.cola || [], entregados14: d.entregados14 || 0 });
      applyTaller(d.taller);
    }).catch(() => {}).finally(() => { renderQueue(); if (state.model) update(); });
  }

  /* ---------------- pantallas en pixel art según el estado de la hoja Taller ---------------- */
  // "Vacaciones": tú rodando en la Himalaya. "En mantenimiento": tú reparando la impresora con el gato.
  // Colores de tu Himalaya 411 y del equipaje: cámbialos aquí
  const MOTO = { tanque: "#1b1c20", brillo: "#44474f", detalle: "#e8792b", sombra: "#b85a1c", chaqueta: "#3a3f4a", casco: "#16161a" };

  function pantallaPixel(tipo, prueba) {
    if (document.querySelector(".vacaciones")) return;
    const taller_ = tipo === "mantenimiento";
    try { if (!prueba && sessionStorage.getItem("hhh-" + tipo)) return; } catch (e) { /* sin almacenamiento: se muestra */ }
    const box = document.createElement("div");
    box.className = "vacaciones";
    if (taller_) box.classList.add("es-taller"); // el cuadro de texto más arriba: la escena es más alta
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", taller_ ? "La impresora está en mantenimiento" : "Estamos de vacaciones");
    const cv = document.createElement("canvas");
    const txt = document.createElement("div");
    txt.className = "vac-txt";
    const l1 = document.createElement("p"), l2 = document.createElement("p"), btn = document.createElement("button");
    l1.className = "pix";
    l1.textContent = taller.mensaje || (taller_ ? "Le estamos haciendo mantenimiento a la impresora" : "Salimos a rodar en la Himalaya");
    // la fecha de la celda "Imprimimos a partir de" de la hoja Taller; en la prueba, una de ejemplo a una semana
    const ejemplo = new Date();
    ejemplo.setDate(ejemplo.getDate() + 7);
    const vuelta = taller.desde && diasHastaInicio() > 0 ? `Volvemos a imprimir el ${fmtDay(taller.desde)}.`
      : prueba ? `Volvemos a imprimir el ${fmtDay(ejemplo)}.` : "Volvemos pronto.";
    l2.textContent = `${vuelta} ${taller.recibe ? "Mientras tanto puedes cotizar y dejar tu pedido." : ""}`;
    btn.type = "button";
    btn.textContent = "Ver la página ▸";
    txt.append(l1, l2, btn);
    box.append(cv, txt);
    document.body.append(box);
    document.body.style.overflow = "hidden";

    const g = cv.getContext("2d");
    let W = 0, H = 0, P = 1, titulo = null, raf = 0, last = 0, dist = 0, t = 0;
    const humo = [];
    const resize = () => {
      // el taller necesita más ancho (escritorio, silla y el paseo del gato)
      P = taller_ ? Math.max(2, Math.min(Math.floor(innerHeight / 170), innerWidth / 150))
        : Math.max(3, Math.round(Math.min(innerWidth, innerHeight * 1.7) / 240));
      W = Math.ceil(innerWidth / P);
      H = Math.ceil(innerHeight / P);
      cv.width = W;
      cv.height = H;
      cv.style.width = W * P + "px";
      cv.style.height = H * P + "px";
      titulo = null;
    };
    resize();
    addEventListener("resize", resize);
    if (prueba) t = +new URLSearchParams(location.search).get(tipo) || 0;

    // pixeles, líneas y discos sobre la rejilla baja
    const R = (x, y, w, h, c) => { g.fillStyle = c; g.fillRect(Math.round(x), Math.round(y), w, h); };
    const L = (x0, y0, x1, y1, c, w = 1) => {
      g.fillStyle = c;
      const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) || 1;
      for (let i = 0; i <= n; i++) g.fillRect(Math.round(x0 + ((x1 - x0) * i) / n), Math.round(y0 + ((y1 - y0) * i) / n), w, w);
    };
    const D = (cx, cy, r, c) => {
      g.fillStyle = c;
      for (let y = -r; y <= r; y++) { const h = Math.floor(Math.sqrt(r * r - y * y) + 0.3); g.fillRect(Math.round(cx) - h, Math.round(cy) + y, 2 * h + 1, 1); }
    };
    const hsh = (n) => { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };
    const ns = (x) => { const i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f); return hsh(i) * (1 - u) + hsh(i + 1) * u; };

    // texto con la fuente pixel, sin suavizado y con sombra
    function crisp(text, size, color, shadow) {
      const c = document.createElement("canvas"), x = c.getContext("2d");
      c.width = text.length * size + 2;
      c.height = size + 2;
      x.font = `${size}px "Press Start 2P", monospace`;
      x.textBaseline = "top";
      x.fillText(text, 0, 0);
      const src = x.getImageData(0, 0, c.width, c.height).data, out = x.createImageData(c.width, c.height);
      const on = (i) => src[i * 4 + 3] >= 110;
      const put = (i, hex) => { out.data.set([parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16), 255], i * 4); };
      for (let i = 0; i < c.width * c.height; i++) if (on(i)) put(i + c.width + 1, shadow);
      for (let i = 0; i < c.width * c.height; i++) if (on(i)) put(i, color);
      x.putImageData(out, 0, 0);
      return c;
    }

    // letras de 3×5 para los letreros de la carretera
    const DIG = {
      0: ["111", "101", "101", "101", "111"], 1: ["010", "110", "010", "010", "111"], 2: ["111", "001", "111", "100", "111"],
      3: ["111", "001", "111", "001", "111"], 4: ["101", "101", "111", "001", "001"], 5: ["111", "100", "111", "001", "111"],
      6: ["111", "100", "111", "101", "111"], 7: ["111", "001", "010", "010", "010"], 8: ["111", "101", "111", "101", "111"],
      9: ["111", "101", "111", "001", "111"], K: ["101", "110", "100", "110", "101"], M: ["101", "111", "111", "101", "101"],
      I: ["111", "010", "010", "010", "111"], A: ["010", "101", "111", "101", "101"], U: ["101", "101", "101", "101", "111"], Z: ["111", "001", "010", "100", "111"], " ": ["000", "000", "000", "000", "000"],
    };
    const tiny = (s, x, y, c) => [...s].forEach((d, k) => DIG[d].forEach((row, j) => [...row].forEach((b, i) => b === "1" && R(x + k * 4 + i, y + j, 1, 1, c))));

    // una moto con su piloto; dir 1 va a la derecha (la tuya), dir -1 viene de frente por el otro carril
    function moto(ox, oy, o) {
      const dir = o.dir || 1, bob = Math.floor(t * 9 + (o.fase || 0)) % 3 === 0 ? -1 : 0; // el golpe del monocilíndrico
      const X = (x) => ox + dir * x;
      const r = (x, y, w, h, c) => R(dir > 0 ? ox + x : ox - x - w + 1, oy + y + bob, w, h, c);
      const l = (x0, y0, x1, y1, c, w) => L(X(x0), oy + y0 + bob, X(x1), oy + y1 + bob, c, w);
      const rueda = (cx, cy, rad) => {
        const a0 = dist / rad, wx = X(cx), wy = oy + cy;
        for (let k = 0; k < 4; k++) { const a = a0 + (k * Math.PI) / 4; L(wx - Math.cos(a) * (rad - 2), wy - Math.sin(a) * (rad - 2), wx + Math.cos(a) * (rad - 2), wy + Math.sin(a) * (rad - 2), "#8d929b"); }
        for (let k = 0; k < 72; k++) {
          const a = (k / 72) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
          R(wx + c * rad, wy + s * rad, 1, 1, "#141418");
          R(wx + c * (rad - 1), wy + s * (rad - 1), 1, 1, "#26262c");
          R(wx + c * (rad - 2), wy + s * (rad - 2), 1, 1, "#b8bec7");
        }
        R(wx - 1, wy - 1, 2, 2, "#d9dee5");
      };
      rueda(10, -8, 8);  // trasera 17"
      rueda(47, -9, 9);  // delantera 21"
      l(10, -8, 23, -12, "#2b2b30", 2);              // basculante
      l(47, -9, 39, -33, "#2b2b30", 2);              // barras
      l(45, -14, 41, -26, "#c9ced6", 1);
      l(23, -12, 23, -26, "#1f1f24"); l(23, -26, 38, -33, "#1f1f24"); l(33, -14, 38, -33, "#1f1f24"); l(23, -24, 4, -27, "#1f1f24");
      l(31, -12, 22, -10, "#b8bec7"); l(22, -10, 11, -16, "#b8bec7"); // escape
      r(1, -19, 10, 4, "#22222a"); r(0, -18, 1, 2, "#9aa0a6");
      r(21, -21, 11, 10, "#3a3a40");                 // motor 411
      for (let k = 0; k < 4; k++) r(23, -20 + k * 2, 8, 1, "#6b6f78");
      r(20, -13, 13, 4, "#8d929b"); r(20, -10, 14, 2, "#55595f");
      r(1, -27, 8, 2, "#1f1f24"); r(0, -27, 2, 1, "#ff3b3b");
      if (o.equipaje) {                             // maletero atrás y bolso en el puesto del parrillero
        r(3, -29, 12, 1, "#1f1f24");
        r(2, -38, 11, 9, "#17181c"); r(2, -38, 11, 1, "#4a4d55"); r(3, -37, 9, 1, "#2c2e35"); r(2, -33, 11, 1, "#8d929b"); r(10, -35, 2, 1, "#8d929b");
        r(13, -34, 6, 6, "#2a2e36"); r(13, -34, 6, 1, "#3c414b"); r(15, -34, 1, 6, MOTO.detalle);
      }
      if (o.bandera) {                              // bandera de Venezuela con su arco de estrellas
        l(1, -30, 1, -50, "#16161a");
        for (let i = 0; i < 9; i++) {
          const y = Math.round(Math.sin(t * 10 + i * 0.9) * 0.8 + i * 0.15);
          r(0 - i, -50 + y, 1, 2, "#ffcc00"); r(0 - i, -48 + y, 1, 2, "#00247d"); r(0 - i, -46 + y, 1, 2, "#cf142b");
          if (i % 2 === 1) r(0 - i, -48 + y + (i === 3 || i === 5 ? 1 : 0), 1, 1, "#ffffff");
        }
      }
      r(13, -28, 11, 2, "#1a1a1e"); r(18, -29, 7, 1, "#1a1a1e");  // sillín
      r(25, -32, 11, 1, o.tanque); r(24, -31, 13, 5, o.tanque); r(27, -31, 6, 1, o.brillo); r(30, -29, 3, 1, MOTO.detalle);
      l(37, -33, 38, -23, "#1f1f24"); l(38, -23, 33, -21, "#1f1f24"); // defensas del tanque
      l(39, -24, 50, -21, "#1f1f24", 2);            // guardabarros alto
      r(38, -36, 5, 6, "#1f1f24");                  // farola (la luz va aparte, encima de la noche)
      l(38, -37, 36, -45, "#9cc7ef", 2);            // parabrisas
      r(30, -16, 4, 3, "#16161a"); r(28, -15, 3, 1, "#55595f"); // bota y estribo
      l(31, -18, 32, -24, "#4a4e57", 2); l(21, -30, 31, -25, "#4a4e57", 3); // pierna
      l(20, -33, 25, -43, o.chaqueta, 4); l(20, -34, 24, -42, MOTO.detalle, 1); // chaqueta
      if (o.saluda) {                               // saludo motero: la mano arriba
        const w = Math.round(Math.sin(t * 18 + (o.fase || 0)));
        l(26, -41, 29 + w, -50, o.chaqueta, 2); r(29 + w, -53, 2, 3, "#16161a");
      } else {
        l(26, -40, 34, -38, o.chaqueta, 2); r(34, -39, 2, 2, "#16161a"); // brazo y guante
      }
      l(34, -38, 38, -37, "#16161a"); l(36, -38, 35, -43, "#16161a"); r(34, -44, 2, 1, "#16161a"); // manubrio y espejo
      for (let i = 1; i <= 4; i++) r(24 - i, -44 + Math.round(Math.sin(t * 14 + i) * 0.8 + i * 0.25), 1, 1, MOTO.detalle); // bufanda
      D(X(27), oy - 47 + bob, 4, o.casco); r(25, -50, 2, 1, "#5a5d66"); r(28, -48, 4, 2, "#2d3a4f"); r(29, -45, 3, 2, "#3a3c44"); // casco con brillo
      l(24, -51, 32, -52, o.casco); r(23, -48, 1, 3, MOTO.detalle);
      return { lx: X(41), ly: oy - 32 + bob, cx: X(0), cy: oy - 27 + bob, dir, gy: oy };
    }

    // ciclo del ambiente (~70 s): atardecer → noche con luna → neblina → amanece → aguacero → escampa
    const CICLO = 70;
    const subir = (x, a, b) => Math.min(1, Math.max(0, (x - a) / (b - a)));
    const ambiente = () => {
      const c = (t % CICLO) / CICLO;
      const noche = c < 0.4 ? subir(c, 0.08, 0.22) : 1 - subir(c, 0.52, 0.66);
      const niebla = c < 0.5 ? subir(c, 0.34, 0.44) : 1 - subir(c, 0.57, 0.68);
      const lluvia = c < 0.85 ? subir(c, 0.72, 0.78) : 1 - subir(c, 0.93, 0.99);
      return { noche, niebla, lluvia };
    };

    function frame() {
      const { noche, niebla, lluvia } = ambiente();
      const hz = Math.floor(H * 0.62);
      const rt = hz + Math.floor((H - hz) * 0.32), rb = H - Math.floor((H - hz) * 0.14);
      const gy = Math.round(rt + (rb - rt) * 0.62), gy2 = Math.round(rt + (rb - rt) * 0.3);
      // cielo de atardecer por franjas, con tramado entre una y otra
      const sky = ["#2b1b4a", "#3e1f66", "#5e2577", "#8a3274", "#c24a6c", "#e9715f", "#f7a35c"];
      const bh = hz / sky.length;
      sky.forEach((c, k) => {
        R(0, k * bh, W, Math.ceil(bh), c);
        if (k) for (let x = (k % 2); x < W; x += 2) R(x, Math.round(k * bh) - 1, 1, 1, c);
      });
      // sol con franjas: se esconde detrás de las montañas al anochecer
      const sr = Math.round(Math.min(W, H) * 0.12), sx = Math.round(W * 0.82), sy = hz - Math.round(sr * 1.5) + Math.round(noche * sr * 3);
      g.globalAlpha = 1 - lluvia * 0.9; // con aguacero el sol se pierde entre las nubes
      for (let y = -sr; y <= sr; y++) {
        if (y > 0 && y % 4 === 0) continue;
        const h = Math.floor(Math.sqrt(sr * sr - y * y));
        R(sx - h, sy + y, 2 * h + 1, 1, y < -sr / 3 ? "#ffe66d" : y < sr / 4 ? "#ffc15e" : "#ff9f43");
      }
      g.globalAlpha = 1;
      // nubes
      for (let k = 0; k < 4; k++) {
        const cx = ((hsh(k + 9) * W * 1.6 - dist * 0.05 * (1 + k * 0.2)) % (W * 1.6) + W * 1.6) % (W * 1.6) - W * 0.3;
        const cy = 10 + hsh(k + 3) * hz * 0.4;
        R(cx, cy, 14, 2, "#f6c6c0"); R(cx + 3, cy - 2, 8, 2, "#f6c6c0"); R(cx + 2, cy + 2, 12, 1, "#d98fa0");
      }
      // nubarrones del aguacero: bajan desde arriba y tapan el cielo
      if (lluvia > 0) {
        g.globalAlpha = lluvia;
        for (let x = 0; x < W; x++) {
          const wx = x + dist * 0.12, h = (hz * 0.25 + ns(wx / 16) * hz * 0.2 + ns(wx / 5) * 4) * lluvia;
          R(x, 0, 1, h, "#3b3a52");
          R(x, h - 2, 1, 2, ns(wx / 16 + 0.3) > 0.5 ? "#55536f" : "#46445e");
        }
        g.globalAlpha = 1;
      }
      // Himalaya nevado al fondo
      const o1 = dist * 0.08;
      for (let x = 0; x < W; x++) {
        const wx = x + o1, h = 8 + ns(wx / 20) * 34 + ns(wx / 6) * 6, top = Math.round(hz - h);
        R(x, top, 1, hz - top, "#3b2559");
        const nieve = h - 30; // solo los picos altos llevan nieve; la ladera derecha en sombra
        if (nieve > 0) R(x, top, 1, Math.ceil(nieve * 0.7 + ns(wx / 3) * 2), ns(wx / 20 + 0.08) > ns(wx / 20) ? "#f1ecfa" : "#b8acd6");
      }
      // colinas cercanas con pinos
      const o2 = dist * 0.25, colina = (x) => 5 + ns((x + o2) / 30) * 12;
      for (let x = 0; x < W; x++) R(x, hz - colina(x), 1, colina(x) + 1, "#24183a");
      for (let i = Math.floor(o2 / 9); i * 9 - o2 < W + 6; i++) {
        if (hsh(i + 0.5) < 0.55) continue;
        const x = i * 9 - o2, y = hz - colina(x);
        R(x, y - 6, 1, 2, "#1a1029"); R(x - 1, y - 4, 3, 2, "#1a1029"); R(x - 2, y - 2, 5, 2, "#1a1029");
      }
      // tierra, carretera y orilla
      R(0, hz, W, rt - hz, "#6e3f55");
      const o3 = dist * 0.6;
      for (let i = Math.floor(o3 / 5); i * 5 - o3 < W; i++) if (hsh(i) > 0.7) R(i * 5 - o3, hz + 2 + hsh(i + 7) * (rt - hz - 3), 2, 1, "#8a5568");
      R(0, rt, W, rb - rt, "#2b2833");
      R(0, rt, W, 1, "#d8d3e0"); R(0, rb - 1, W, 1, "#d8d3e0");
      const mid = Math.round((rt + rb) / 2) - 2;
      for (let x = -((dist % 18)); x < W; x += 18) R(x, mid, 10, 1, "#ffd166");
      for (let i = Math.floor(dist / 4); i * 4 - dist < W; i++) if (hsh(i + 1.3) > 0.8) R(i * 4 - dist, rt + 2 + hsh(i + 2) * (rb - rt - 4), 1, 1, "#3a3644");
      R(0, rb, W, H - rb, "#4a2c45");
      // letreros con los kilómetros que llevas rodando desde que abriste la página (1 km cada 2 s)
      const sxg = 420 - (dist % 420) + W * 0.2;
      if (sxg < W + 30) {
        const km = `KM ${Math.round(((Math.floor(dist / 420) + 1) * 420) / 140)}`, sw = km.length * 4 + 3;
        R(sxg + Math.floor(sw / 2), rt - 15, 1, 15, "#9aa0a6");
        R(sxg, rt - 22, sw, 8, "#2f7d4a"); R(sxg, rt - 22, sw, 1, "#e9f5ec"); R(sxg, rt - 15, sw, 1, "#e9f5ec");
        tiny(km, sxg + 2, rt - 20, "#e9f5ec");
      }
      // los grupos que vienen de frente por el otro carril, y tu moto con su humo
      const bx = Math.max(4, Math.round(W * 0.3) - 10);
      const luces = [];
      let saludo = false;
      for (const m of motos) {
        const cerca = Math.abs(m.x - 28 - (bx + 28)) < 70;
        saludo = saludo || cerca;
        luces.push(moto(Math.round(m.x), gy2, { dir: -1, tanque: m.tanque, brillo: m.tanque, chaqueta: m.chaqueta, casco: m.casco, fase: m.fase, saluda: cerca }));
      }
      if (Math.floor(t * 20) % 3 === 0) humo.push({ x: bx, y: gy - 17, r: 1, a: 0.6 });
      for (const p of humo) { p.x -= 1.6; p.y -= 0.15; p.r += 0.08; p.a -= 0.012; }
      while (humo.length && humo[0].a <= 0) humo.shift();
      for (const p of humo) { g.globalAlpha = Math.max(0, p.a); D(p.x, p.y, Math.round(p.r), "#d9cfe6"); }
      g.globalAlpha = 1;
      luces.push(moto(bx, gy, { tanque: MOTO.tanque, brillo: MOTO.brillo, chaqueta: MOTO.chaqueta, casco: MOTO.casco, equipaje: true, bandera: true, saluda: saludo }));

      // la noche: todo se oscurece; las estrellas, la luna y las luces quedan encima
      if (noche > 0) {
        g.globalAlpha = noche * 0.68;
        R(0, 0, W, H, "#0b0822");
        g.globalAlpha = 1;
        // en celular el cuadro de texto ocupa el centro: la luna sale entre el título y el cuadro
        const angosto = W < 180;
        const mx = Math.round(W * (angosto ? 0.85 : 0.1)), my = Math.round(angosto ? H * 0.17 : hz * 0.62) - Math.round(noche * 8);
        g.globalAlpha = noche;
        D(mx, my, 6, "#f4f1e1"); R(mx - 2, my - 2, 2, 2, "#d6d1bd"); R(mx + 2, my + 1, 2, 1, "#d6d1bd"); R(mx - 1, my + 3, 1, 1, "#d6d1bd");
        g.globalAlpha = 1;
        for (const lz of luces) {
          g.globalAlpha = noche * 0.18; // haz de la farola sobre la carretera
          for (let d = 0; d < 50; d++) {
            const h = 1 + d * 0.22;
            R(lz.lx + lz.dir * (d + 3), Math.min(lz.ly - h * 0.4 + d * 0.3, lz.gy - h), 1, h * 1.3, "#fff3b0");
          }
          g.globalAlpha = noche;
          R(lz.cx - (lz.dir > 0 ? 1 : 0), lz.cy, 2, 1, "#ff3b3b");
          g.globalAlpha = 1;
        }
      }
      for (const lz of luces) D(lz.lx, lz.ly, 2, "#fff3b0");
      for (let k = 0; k < 24; k++) {
        if (k >= 14 && noche < 0.5) continue; // de noche salen más estrellas
        if (Math.sin(t * 3 + k * 7) > -0.3) { g.globalAlpha = Math.min(1, 0.45 + noche); R(hsh(k) * W, hsh(k + 40) * hz * (k < 14 ? 0.35 : 0.55), 1, 1, "#fff4e0"); }
      }
      g.globalAlpha = 1;

      // neblina: franjas que se arrastran sobre las colinas y la carretera
      if (niebla > 0) {
        for (let k = 0; k < 6; k++) {
          const y0 = hz - 16 + k * Math.round((rb - hz + 10) / 6), off = dist * (0.35 + k * 0.15) + k * 57;
          g.globalAlpha = niebla * (0.28 + (k % 2) * 0.12);
          for (let x = 0; x < W; x += 2) {
            const d = ns((x + off) / 28 + k * 10);
            if (d > 0.4) R(x, y0 + Math.round(ns((x + off) / 9) * 3), 2, 2 + Math.round(d * 5), "#cfc8e0");
          }
        }
        g.globalAlpha = 1;
      }

      // aguacero: cielo gris, gotas inclinadas por el viento, salpicaduras y algún relámpago
      if (lluvia > 0) {
        g.globalAlpha = lluvia * 0.38;
        R(0, 0, W, H, "#2a2d3e");
        g.globalAlpha = lluvia * 0.75;
        const gotas = Math.round((W * H) / 90);
        for (let k = 0; k < gotas; k++) {
          const v = 150 + hsh(k + 3) * 70;
          const y = (hsh(k + 77) * H + t * v) % (H + 6) - 6;
          const x = (((hsh(k) * W * 1.4 - t * v * 0.35 - (y * 0.35)) % (W * 1.4)) + W * 1.4) % (W * 1.4);
          L(x, y, x - 1, y + 3, k % 3 ? "#a9b8d9" : "#d3dcf0");
        }
        for (let k = 0; k < 26; k++) {
          const f = t * 3 + hsh(k), n = Math.floor(f);
          if (f - n > 0.35) continue;
          const x = hsh(k * 13 + n) * W, y = rt + 2 + hsh(k * 7 + n) * (rb - rt - 4);
          R(x - 1, y - 1, 1, 1, "#c7d2ea"); R(x + 1, y - 1, 1, 1, "#c7d2ea"); R(x, y, 1, 1, "#c7d2ea");
        }
        if (lluvia > 0.9 && Math.sin(t * 1.3) > 0.985) { g.globalAlpha = 0.45; R(0, 0, W, H, "#f4f1ff"); }
        g.globalAlpha = 1;
        for (const lz of luces) if (noche < 0.5) D(lz.lx, lz.ly, 1, "#fff3b0"); // de día con lluvia también se prende la farola
      }

      dibujarTitulo();
    }

    // título con las letras ondulando
    function dibujarTitulo() {
      const texto = taller_ ? "MANTENIMIENTO" : "VACACIONES";
      const fs = W >= texto.length * 16 + 16 ? 16 : 8;
      if (!titulo) titulo = crisp(texto, fs, "#ffd166", "#a23a72");
      const tx = Math.round((W - titulo.width) / 2), ty = Math.round(H * 0.08);
      for (let k = 0; k < texto.length; k++) {
        const dy = Math.round(Math.sin(t * 4 + k * 0.6) * (fs / 8) * 1.5);
        g.drawImage(titulo, k * fs, 0, fs + 1, titulo.height, tx + k * fs, ty + dy, fs + 1, titulo.height);
      }
    }

    // ---- mantenimiento: tú sentado en el escritorio reparando la A1, con la lámpara y el gato ----
    const GATO = "#141416", BLANCO = "#f1eee6", PIEL = "#c58c63", PELO = "#1a1414";
    // el gato negro con blanco: una pose por momento (dir 1 mira a la derecha)
    function gato(ox, oy, pose, dir, paso) {
      const r = (x, y, w, h, c) => R(dir > 0 ? ox + x : ox - x - w + 1, oy + y, w, h, c);
      const ojo = (x, y) => r(x, y, 1, 1, "#9be15d");
      if (pose === "duerme") {
        const resp = Math.sin(t * 2) > 0 ? 0 : 1; // respira
        r(-6, -5 + resp, 12, 5 - resp, GATO); r(-5, -6 + resp, 10, 1, GATO);
        r(2, -8 + resp, 5, 4, GATO); r(2, -9 + resp, 1, 1, GATO); r(5, -9 + resp, 1, 1, GATO);
        r(4, -6 + resp, 2, 1, "#5a5a60"); r(5, -5 + resp, 2, 1, BLANCO);
        r(-7, -1, 12, 1, GATO); r(3, -1, 3, 1, BLANCO);
        return;
      }
      if (["sienta", "maulla", "pata", "lava", "mira", "mimos"].includes(pose)) {
        r(-3, -10, 7, 10, GATO); r(1, -9, 2, 7, BLANCO);           // cuerpo sentado y pecho blanco
        const cola = pose === "mira" ? Math.round(Math.sin(t * 9) * 2) : 0; // al cazar mueve la punta de la cola
        r(-8, -1, 6, 1, GATO); r(-8 + cola, -3, 1, 2, GATO);       // cola en el piso
        const p = pose === "pata" && Math.sin(t * 10) > 0 ? -3 : 0; // pata que molesta
        r(2, -1 + p, 2, 1, BLANCO); r(4, -1, 1, 1, BLANCO);
        const arriba = pose === "mira" ? -1 : 0;                   // mirando la polilla
        r(-1, -15 + arriba, 6, 5, GATO); r(-1, -16 + arriba, 1, 1, GATO); r(3, -16 + arriba, 1, 1, GATO);
        r(3, -12 + arriba, 2, 2, BLANCO);
        if (pose === "mimos") r(2, -14, 2, 1, "#5a5a60"); else ojo(3, -14 + arriba * 2); // con mimos cierra los ojos
        if (pose === "maulla" && Math.sin(t * 6) > 0) r(4, -11, 1, 1, "#e46f8a");
        if (pose === "lava" && Math.sin(t * 8) > 0) { r(3, -11, 1, 3, BLANCO); r(4, -11, 1, 1, "#e46f8a"); } // se lame la pata
        return;
      }
      if (pose === "estira") {                                      // patas delanteras estiradas, cola arriba
        r(-6, -7, 6, 4, GATO); r(0, -5, 6, 3, GATO); r(6, -3, 3, 1, BLANCO); r(-6, -3, 1, 3, GATO); r(-3, -3, 1, 3, GATO);
        r(-5, 0, 1, 0, GATO); r(-6, -12, 1, 5, GATO);
        r(5, -8, 5, 5, GATO); r(5, -9, 1, 1, GATO); r(8, -9, 1, 1, GATO); r(8, -5, 2, 2, BLANCO); r(8, -7, 1, 1, "#5a5a60");
        return;
      }
      // camina, come o salta
      const sube = pose === "salta" ? -2 : 0;
      r(-6, -8 + sube, 12, 5, GATO); r(3, -7 + sube, 3, 4, BLANCO); r(-3, -3 + sube, 5, 1, "#2a2a2e");
      const f = pose === "camina" || pose === "frota" ? Math.floor(paso * 6) % 2 : 0;
      const pierna = (x, alt) => { r(x, -3 + sube, 1, pose === "salta" ? 2 : 3, GATO); r(x + (pose === "salta" ? alt : 0), -1 + sube, 1, 1, BLANCO); };
      pierna(-5 + f, -2); pierna(-3 - f, -2); pierna(3 + f, 2); pierna(5 - f, 2);
      r(-7, -12 + sube, 1, 5, GATO); r(-8, -13 + sube, 1, 2, GATO);  // cola parada
      const cab = pose === "come" ? 4 : 0;                           // al comer baja la cabeza al plato
      r(5, -12 + sube + cab, 5, 5, GATO); r(5, -13 + sube + cab, 1, 1, GATO); r(8, -13 + sube + cab, 1, 1, GATO);
      r(8, -9 + sube + cab, 2, 2, BLANCO); if (!cab) ojo(8, -11 + sube);
    }

    // recorrido del gato (s): entra, pide comida, come, se lava, se frota en tu pierna, se sube al escritorio,
    // tumba el tornillo, caza una polilla, se sienta a tu lado (y lo consientes), duerme encima de la impresora,
    // salta a la repisa, tumba los rollos de filamento y se va
    const RUTA = [
      [0, 5, "entra", 0, 32, 0, "camina", 1],
      [5, 8.5, 32, 0, 32, 0, "maulla", 1],
      [8.5, 13, 32, 0, 32, 0, "come", 1],
      [13, 16, 32, 0, 32, 0, "lava", 1],
      [16, 17, 32, 0, 58, 0, "camina", 1],
      [17, 20, 58, 0, 58, 0, "frota", 1],
      [20, 22.4, 58, 0, 130, 0, "camina", 1],
      [22.4, 23, 130, 0, 130, -34, "salta", 1],
      [23, 24.4, 130, -34, 128, -34, "camina", -1],
      [24.4, 27, 128, -34, 128, -34, "pata", -1],
      [27, 31, 128, -34, 128, -34, "mira", -1],
      [31, 31.6, 128, -34, 128, -34, "caza", -1],
      [31.6, 33, 128, -34, 106, -34, "camina", -1],
      [33, 40, 106, -34, 106, -34, "mimos", -1],
      [40, 40.8, 106, -34, 82, -90, "salta", -1],
      [40.8, 42, 82, -90, 82, -90, "sienta", -1],
      [42, 56, 82, -90, 82, -90, "duerme", -1],
      [56, 58, 82, -90, 82, -90, "estira", -1],
      [58, 58.6, 82, -90, 36, -80, "salta", -1],
      [58.6, 64, 36, -80, -4, -80, "camina", -1],
      [64, 64.6, -4, -80, -14, 0, "salta", -1],
      [64.6, 68, -14, 0, "entra", 0, "camina", -1],
    ];
    const CORAZON = ["01010", "11111", "01110", "00100"];
    const corazones = (x, y, desde) => {
      for (let k = 0; k < 3; k++) {
        const p = ((t - desde) * 0.6 + k / 3) % 1;
        g.globalAlpha = 1 - p;
        CORAZON.forEach((row, j) => [...row].forEach((b, i) => b === "1" && R(x + i + Math.round(Math.sin(p * 7 + k) * 2) + k * 4 - 4, y + j - Math.round(p * 14), 1, 1, "#ff6b8a")));
      }
      g.globalAlpha = 1;
    };

    // lo que haces tú, sentado de espaldas frente a la A1; al final te levantas a recoger lo que tumbó el gato
    const PIEL2 = "#a87452", PELO2 = "#33272a";
    const CAMISA = "#26282e", CAMISA_L = "#363945", CAMISA_D = "#1a1b20";
    const JEAN = "#2f3e5c", JEAN_D = "#25324b", JEAN_L = "#3d5078";
    const SILLA = "#2c2c33", SILLA_L = "#45454f", MALLA = "#222228";
    const ROLLOS = ["#e8792b", "#eeeef2", "#3b82f6", "#3ddc84"];
    const ACT = [[0, 6.4, "repara"], [6.4, 8.6, "dando"], [8.6, 12.6, "cafe"], [12.6, 17, "mueve"], [17, 20, "mira"],
      [20, 26, "limpia"], [26, 33.4, "repara"], [33.4, 40, "mimos"], [40, 46, "mueve"], [46, 50, "cafe"], [50, 58.8, "repara"], [58.8, 68, "voltea"]];
    const SX = (k) => 1 + k * 10;   // rollos en la repisa
    const RESTO = [-18, 6, 26, 54];  // dónde quedan en el piso
    const CAE = [0, 1, 2, 3].map((k) => 58.6 + (36 - (SX(k) + 3)) / (40 / 5.4));
    const PLAN = (() => {
      const out = [{ t0: 68, t1: 69, x0: 75, x1: 75, act: "levanta" }];
      let tt = 69, x = 75;
      for (const [nx, que] of [[54, "s3"], [26, "s2"], [6, "s1"], [-18, "s0"], [16, "repisa"], [120, "tornillo"], [124, "mesa"], [75, "silla"]]) {
        const d = Math.abs(nx - x) / 25;
        out.push({ t0: tt, t1: tt + d, x0: x, x1: nx, act: "camina" });
        tt += d;
        const dur = que === "repisa" ? 2.2 : que === "silla" ? 0.6 : 0.8;
        out.push({ t0: tt, t1: tt + dur, x0: nx, x1: nx, act: que === "repisa" ? "alza" : que === "mesa" ? "mesa" : que === "silla" ? "levanta" : "agacha", que });
        tt += dur;
        x = nx;
      }
      return out;
    })();
    const paso = (que) => PLAN.find((p) => p.que === que);
    const CICLO_GATO = Math.ceil(PLAN[PLAN.length - 1].t1) + 1;
    const mezcla = (a, b, u) => a + (b - a) * u;

    // un rollo: en la repisa, cayendo y rodando, en el piso, en tu brazo (null) o de vuelta en la repisa
    function rollo(k, c) {
      const sx = SX(k), rest = RESTO[k], rec = paso("s" + k).t0 + 0.5, pone = paso("repisa").t0 + 0.4 + k * 0.4;
      if (c < CAE[k] || c >= pone) return { x: sx, y: -85 };
      if (c >= rec) return null;
      const d = c - CAE[k];
      if (d < 0.45) { const u = d / 0.45; return { x: sx + (rest - sx) * 0.3 * u, y: -85 + u * u * 81 }; }
      if (d < 1.3) { const u = (d - 0.45) / 0.85; return { x: sx + (rest - sx) * (0.3 + 0.7 * u), y: -4 - (u < 0.25 ? Math.sin((u / 0.25) * Math.PI) * 3 : 0) }; }
      return { x: rest, y: -4 };
    }

    function frameTaller() {
      const fy = Math.round(H * 0.95), ox = Math.round(W / 2 - 68), c = t % CICLO_GATO;
      const r = (x, y, w, h, col) => R(ox + x, fy + y, w, h, col);
      const l = (x0, y0, x1, y1, col, w) => L(ox + x0, fy + y0, ox + x1, fy + y1, col, w);
      const dibujaRollo = (x, y, k) => {
        D(ox + x, fy + y, 4, ROLLOS[k]); D(ox + x, fy + y, 1, "#2a2a2e");
        const a = x * 0.6;
        R(ox + x + Math.round(Math.cos(a) * 3), fy + y + Math.round(Math.sin(a) * 3), 1, 1, "#2a2a2e");
        R(ox + x - 2, fy + y - 3, 2, 1, "rgba(255,255,255,.45)");
      };
      const taza = (x, y) => {
        r(x, y, 5, 6, "#e9e4f5"); r(x + 4, y, 1, 6, "#c9c2d9"); r(x + 5, y + 1, 1, 3, "#e9e4f5"); r(x + 1, y, 3, 1, "#3d2516");
      };
      // brazo desde el hombro hasta la mano: manga negra, antebrazo con sombra y la mano
      const brazo = ([sx, sy], [hx, hy]) => {
        const mx = sx + (hx - sx) * 0.3, my = sy + (hy - sy) * 0.3;
        l(sx - 1, sy - 1, mx - 1, my - 1, CAMISA, 3);
        l(mx, my, hx, hy, PIEL, 2);
        l(mx + 1, my + 1, hx, hy + 1, PIEL2, 1);
        r(hx - 1, hy - 1, 3, 3, PIEL); r(hx - 1, hy + 1, 3, 1, PIEL2);
      };
      // cabeza de espaldas: pelo con brillos, nuca rebajada y orejas; al voltear se asoma la mejilla
      const cabeza = (cx, cy, giro) => {
        r(cx - 3, cy + 4, 6, 3, PIEL); r(cx - 3, cy + 6, 6, 1, PIEL2);
        D(ox + cx + giro, fy + cy, 6, PELO);
        r(cx + giro - 3, cy - 5, 4, 1, PELO2); r(cx + giro - 5, cy - 3, 2, 1, PELO2); r(cx + giro + 1, cy - 4, 3, 1, PELO2); r(cx + giro + 4, cy - 1, 1, 2, PELO2);
        for (let i = -4; i <= 3; i++) r(cx + giro + i, cy + 6, 1, 1, i % 2 ? PIEL : PELO);
        r(cx + giro - 7, cy - 1, 1, 3, PIEL); r(cx + giro + 6, cy - 1, 1, 3, PIEL);
        if (giro < 0) { r(cx + giro - 7, cy - 2, 2, 5, PIEL); r(cx + giro - 7, cy + 2, 2, 1, PIEL2); }
        if (giro > 0) { r(cx + giro + 5, cy - 2, 2, 5, PIEL); r(cx + giro + 5, cy + 2, 2, 1, PIEL2); }
      };
      const sillaBase = (px) => {
        r(px - 9, -5, 18, 1, SILLA); l(px - 1, -5, px - 9, -3, SILLA); l(px, -5, px + 9, -3, SILLA);
        r(px - 10, -3, 3, 2, "#111114"); r(px - 1, -3, 3, 2, "#111114"); r(px + 8, -3, 3, 2, "#111114");
        r(px - 1, -20, 2, 15, "#6b6f78"); r(px - 1, -20, 1, 15, "#8d929b"); r(px - 2, -12, 4, 3, SILLA);
        r(px - 11, -23, 22, 3, SILLA); r(px - 11, -23, 22, 1, SILLA_L);
      };
      const espaldar = (px) => {
        r(px - 8, -47, 16, 1, SILLA); r(px - 9, -46, 18, 24, SILLA);
        for (let y = -44; y < -24; y += 2) r(px - 7, y, 14, 1, MALLA);
        r(px - 9, -46, 1, 24, SILLA_L); r(px - 8, -47, 16, 1, SILLA_L); r(px - 7, -32, 14, 2, SILLA_L);
      };
      const espalda = (px, y0) => {
        r(px - 9, y0, 18, 1, CAMISA); r(px - 10, y0 + 1, 20, 16, CAMISA);
        r(px - 9, y0 + 1, 6, 1, CAMISA_L); r(px + 4, y0 + 1, 5, 1, CAMISA_L); r(px - 3, y0, 6, 1, CAMISA_D);
        r(px - 1, y0 + 3, 1, 13, CAMISA_D); r(px - 6, y0 + 5, 3, 1, CAMISA_D); r(px + 4, y0 + 5, 3, 1, CAMISA_D);
        r(px - 10, y0 + 3, 1, 13, CAMISA_D); r(px + 9, y0 + 3, 1, 13, CAMISA_D);
        r(px - 2, y0 + 6, 4, 1, "#e8792b"); r(px - 3, y0 + 7, 6, 2, "#e8792b"); r(px - 1, y0 + 7, 3, 1, "#16161a"); // casquito estampado
      };

      // pared, ventana de noche, repisa con rollos y piso de madera
      R(0, 0, W, fy, "#2b2540");
      for (let x = 0; x < W; x += 8) R(x, 0, 1, fy, "#302a47");
      r(-62, -98, 28, 34, "#4a3a2c"); r(-60, -96, 24, 30, "#162040");
      for (let k = 0; k < 5; k++) if (Math.sin(t * 2 + k * 3) > -0.4) r(-58 + hsh(k) * 20, -94 + hsh(k + 9) * 24, 1, 1, "#fff4e0");
      D(ox - 42, fy - 90, 3, "#f4f1e1"); r(-60, -82, 24, 1, "#4a3a2c"); r(-48, -96, 1, 30, "#4a3a2c");
      r(-6, -80, 44, 2, "#6b4a35"); r(-6, -80, 44, 1, "#7f5a41"); r(-4, -78, 1, 4, "#4a3426"); r(35, -78, 1, 4, "#4a3426");
      R(0, fy, W, H - fy, "#3d2b22");
      for (let y = fy + 3; y < H; y += 4) R(0, y, W, 1, "#33241c");
      r(-200, -3, 420, 3, "#241d33");
      // escritorio con cajón
      r(14, -34, 130, 3, "#8a5a3b"); r(14, -34, 130, 1, "#a8714c"); r(14, -31, 130, 1, "#6b4530");
      r(16, -31, 3, 31, "#6b4530"); r(139, -31, 3, 31, "#6b4530"); r(20, -31, 24, 6, "#7a4f34"); r(31, -28, 2, 1, "#c9a66b");

      // lo que haces ahora
      const act = ACT.find((a) => c >= a[0] && c < a[1]);
      const que = act ? act[2] : "orden", u = act ? (c - act[0]) / (act[1] - act[0]) : 0;
      // Bambu A1: base, cama PEI, marco y el eje X con el cabezal (lo mueves a mano)
      let tx = 75, gy = -74;
      if (que === "mueve") { tx = 75 + Math.sin(u * Math.PI * 4) * 14; gy = -74 + Math.sin(u * Math.PI * 2) * 7; }
      r(52, -40, 46, 6, "#d9dce1"); r(52, -40, 46, 1, "#eef0f3"); r(52, -35, 46, 1, "#b8bcc4");
      r(56, -39, 7, 4, "#1f2127"); r(57, -38, 3, 1, "#3b82f6"); r(61, -38, 1, 1, "#3ddc84");
      r(56, -43, 38, 3, "#2a2c33"); for (let x = 58; x < 94; x += 4) r(x, -43, 1, 1, "#3a3d46");
      r(53, -88, 2, 48, "#c7cbd2"); r(95, -88, 2, 48, "#c7cbd2"); r(53, -88, 1, 48, "#e3e6ea"); r(95, -88, 1, 48, "#e3e6ea");
      r(53, -90, 44, 2, "#c7cbd2"); r(53, -90, 44, 1, "#e3e6ea");
      r(55, gy, 40, 2, "#8d929b"); r(55, gy, 40, 1, "#a8adb5");
      l(Math.round(tx) + 3, gy - 6, 92, -88, "#e8792b");
      r(tx - 4, gy - 6, 8, 10, "#e9ebef"); r(tx - 4, gy - 6, 1, 10, "#ffffff"); r(tx + 3, gy - 6, 1, 10, "#c9ccd2");
      r(tx - 2, gy - 4, 4, 3, "#2a2c33"); r(tx - 1, gy + 4, 2, 2, "#ff8a3d");
      // lámpara articulada y su luz
      r(132, -36, 9, 2, "#1f1f24"); r(134, -38, 5, 2, "#1f1f24");
      l(136, -38, 128, -62, "#1f1f24", 2); l(128, -62, 110, -74, "#1f1f24", 2);
      r(100, -76, 11, 3, "#1f1f24"); r(101, -73, 9, 2, "#2c2c33"); r(103, -71, 5, 1, "#fff3b0");
      g.globalAlpha = 0.12;
      for (let y = -70; y < -34; y++) { const k = (y + 70) / 36, w = 8 + k * 60; r(105 - k * 8 - w / 2, y, w, 1, "#ffe7a3"); }
      g.globalAlpha = 1;
      // atomizador de alcohol, el trapo y el tinto
      r(114, -44, 3, 10, "#4aa3df"); r(114, -46, 2, 2, "#e9e4f5"); r(116, -46, 2, 1, "#e9e4f5"); r(114, -40, 3, 2, "#ffffff");
      if (que !== "limpia") { r(40, -36, 6, 2, "#4aa3df"); r(40, -36, 6, 1, "#6cbcf0"); }
      let manoTaza = null;
      if (que === "cafe") {
        const reposo = [87, -38], mesa = [109, -41], boca = [77, -62];
        const ir = (p, q, v) => [mezcla(p[0], q[0], v), mezcla(p[1], q[1], v)];
        manoTaza = u < 0.2 ? ir(reposo, mesa, u / 0.2) : u < 0.35 ? ir(mesa, boca, (u - 0.2) / 0.15) : u < 0.7 ? boca
          : u < 0.85 ? ir(boca, mesa, (u - 0.7) / 0.15) : ir(mesa, reposo, (u - 0.85) / 0.15);
      }
      const tazaEnMano = que === "cafe" && u >= 0.2 && u < 0.85;
      if (!tazaEnMano) {
        taza(107, -40);
        g.globalAlpha = 0.5;
        for (let k = 0; k < 3; k++) { const p = (t * 0.8 + k / 3) % 1; r(109 + Math.round(Math.sin(p * 9 + k) * 1.5), -42 - p * 9, 1, 1, "#e9e4f5"); }
        g.globalAlpha = 1;
      }
      // el plato del gato
      r(40, -3, 8, 3, "#c0392b"); r(39, -3, 10, 1, "#e05a4a");
      if (c > 7.8 && c < 13) r(41, -4, 6, 1, "#8a5a3b");
      // el tornillo: lo tumba el gato y lo recoges al final
      const tRec = paso("tornillo").t0 + 0.5, tMesa = paso("mesa").t0 + 0.4;
      let tz = null;
      if (c < 25.4 || c >= tMesa) tz = [124, -35];
      else if (c < 25.9) tz = [124 - (c - 25.4) * 8, -35];
      else if (c < 26.4) tz = [120, -35 + ((c - 25.9) / 0.5) ** 2 * 34];
      else if (c < tRec) tz = [120, -1];
      if (tz) r(tz[0], tz[1], 2, 1, "#c9ced6");
      // rollos de filamento: en la repisa, cayendo o en el piso
      for (let k = 0; k < 4; k++) { const p = rollo(k, c); if (p) dibujaRollo(Math.round(p.x), Math.round(p.y), k); }
      // la polilla de la lámpara
      if (c > 26 && c < 33) {
        const huye = Math.max(0, c - 31.3);
        const mx = 104 + Math.sin(c * 7) * 6 - huye * 30, my = -64 + Math.cos(c * 9) * 4 - huye * 30;
        const ala = Math.sin(t * 30) > 0 ? 1 : 0;
        r(mx, my, 1, 1, "#8d8778"); r(mx - 1, my - ala, 1, 1, "#c9c2ae"); r(mx + 1, my - ala, 1, 1, "#c9c2ae");
      }

      if (que !== "orden") {
        // sentado de espaldas, de frente a la impresora
        const px = 75;
        sillaBase(px);
        r(px - 7, -8, 4, 3, "#3a3a40"); r(px + 3, -8, 4, 3, "#3a3a40"); r(px - 7, -6, 4, 1, "#2a2a30"); r(px + 3, -6, 4, 1, "#2a2a30"); // suelas
        espalda(px, -57);
        espaldar(px);
        let izq = [px - 13, -38], der = [px + 12, -38], giro = 0;
        if (que === "repara") { const j = Math.round(Math.sin(t * 12)); der = [Math.round(tx) + 2 + j, gy + 1]; izq = [56, -60]; }
        if (que === "mueve") { der = [Math.round(tx) + 4, gy]; izq = [Math.round(tx) - 5, gy]; }
        if (que === "limpia") der = [Math.round(75 + Math.sin(t * 6) * 13), -45];
        if (que === "dando") { izq = [px - 32, -27]; giro = -1; }
        if (que === "mira" || que === "voltea") giro = -1;
        if (que === "mimos") { der = [104 + Math.round(Math.sin(t * 5) * 2), -51]; giro = 1; }
        if (manoTaza) der = manoTaza.map(Math.round);
        brazo([px - 9, -54], izq);
        brazo([px + 8, -54], der);
        if (que === "repara") { r(der[0] + 1, der[1] - 2, 2, 2, "#e8b33f"); l(der[0] + 2, der[1] - 3, der[0] + 4, der[1] - 6, "#9aa0a6"); if (Math.sin(t * 5) > 0.92) r(der[0] + 5, der[1] - 7, 1, 1, "#fff3b0"); }
        if (que === "limpia") { r(der[0] - 3, der[1] - 1, 6, 3, "#4aa3df"); r(der[0] - 3, der[1] - 1, 6, 1, "#6cbcf0"); if (Math.sin(t * 9) > 0.7) r(der[0] + 5, -45, 1, 1, "#ffffff"); }
        if (que === "dando") {
          r(izq[0] - 2, izq[1] - 2, 4, 5, "#d9c27a"); r(izq[0] - 2, izq[1] - 2, 4, 1, "#b89c52");
          for (let k = 0; k < 4; k++) { const p = (c * 2 + k / 4) % 1; r(izq[0], izq[1] + 3 + p * 20, 1, 1, "#8a5a3b"); }
        }
        if (tazaEnMano) taza(der[0] - 2, der[1] - 3);
        cabeza(px, -65, giro);
      } else {
        // te levantas a recoger lo que tumbó el gato
        const p = PLAN.find((s) => c >= s.t0 && c < s.t1) || PLAN[PLAN.length - 1];
        const v = (c - p.t0) / (p.t1 - p.t0), px = Math.round(mezcla(p.x0, p.x1, v));
        const agacha = p.act === "agacha" && v > 0.15 && v < 0.85;
        const f = p.act === "camina" ? Math.floor(t * 8) % 2 : 0, b = agacha ? 14 : 0;
        if (agacha) {
          r(px - 7, -14, 5, 11, JEAN); r(px + 2, -14, 5, 11, JEAN); r(px - 7, -14, 1, 11, JEAN_L); r(px + 6, -14, 1, 11, JEAN_D);
          r(px - 8, -3, 5, 3, "#16161a"); r(px + 3, -3, 5, 3, "#16161a");
        } else {
          r(px - 7, -30, 6, 27 - f * 2, JEAN); r(px + 1, -30, 6, 27 - (1 - f) * 2, JEAN); r(px - 7, -30, 1, 25, JEAN_L); r(px + 6, -30, 1, 25, JEAN_D);
          r(px - 1, -30, 2, 4, JEAN_D); r(px - 8, -3 - f * 2, 7, 3, "#16161a"); r(px + 1, -3 - (1 - f) * 2, 7, 3, "#16161a");
        }
        espalda(px, -57 + b);
        r(px - 9, -41 + b, 18, 10, CAMISA); r(px - 9, -41 + b, 1, 10, CAMISA_D); r(px + 8, -41 + b, 1, 10, CAMISA_D); r(px - 1, -41 + b, 1, 8, CAMISA_D);
        r(px - 8, -31 + b, 16, 2, "#3b2a22"); r(px - 1, -31 + b, 2, 2, "#c9a66b"); // cinturón con hebilla
        let der = [px + 11, -38 + b];
        if (agacha) der = [px + 10, -4];
        if (p.act === "alza") der = [px + 7, -84];
        if (p.act === "mesa") der = [px + 9, -38];
        brazo([px - 9, -54 + b], [px - 12, -38 + b]);
        brazo([px + 8, -54 + b], der);
        const llevo = [0, 1, 2, 3].filter((k) => c >= paso("s" + k).t0 + 0.5 && c < paso("repisa").t0 + 0.4 + k * 0.4);
        llevo.forEach((k, j) => dibujaRollo(px - 14, -36 + b - j * 8, k));
        if (c >= tRec && c < tMesa) r(der[0], der[1] - 2, 2, 1, "#c9ced6");
        cabeza(px, -65 + b, 0);
        sillaBase(75);
        espaldar(75);
      }

      // el gato en su recorrido
      const seg = RUTA.find((sg) => c >= sg[0] && c < sg[1]);
      if (seg) {
        const [t0, t1, x0, y0, x1, y1, pose, dir] = seg, uu = (c - t0) / (t1 - t0);
        const lado = (v) => (v === "entra" ? -ox - 15 : v === "sale" ? W - ox + 15 : v);
        const a = lado(x0), b = lado(x1);
        // al frotarse va y viene contra tu pierna; al cazar salta alto y vuelve al mismo sitio
        const x = a + (b - a) * uu + (pose === "frota" ? Math.sin(c * 3) * 5 : 0);
        const y = y0 + (y1 - y0) * uu - (pose === "salta" ? Math.sin(Math.PI * uu) * 12 : pose === "caza" ? Math.sin(Math.PI * uu) * 18 : 0);
        const vuelta = pose === "frota" ? (Math.cos(c * 3) > 0 ? 1 : -1) : dir;
        gato(ox + Math.round(x), fy + Math.round(y), pose === "caza" ? "salta" : pose === "frota" ? "camina" : pose, vuelta, c);
        if (pose === "frota") corazones(ox + Math.round(x), fy + Math.round(y) - 18, t0);
        if (pose === "mimos" && c > 33.6) corazones(ox + Math.round(x), fy + Math.round(y) - 24, t0);
        const globo = (texto, gx, gy2) => {
          const w = texto.length * 4 + 3;
          R(gx, gy2, w, 9, "#fff4e0"); R(gx + 1, gy2 + 9, 2, 1, "#fff4e0"); R(gx, gy2 + 10, 1, 1, "#fff4e0");
          tiny(texto, gx + 2, gy2 + 2, "#2b1b4a");
        };
        if (pose === "maulla" && c < 8) {
          globo("MIAU", ox + Math.round(x) + 2, fy + Math.round(y) - 28);
          const fx = ox + Math.round(x) + 22, fyy = fy + Math.round(y) - 25; // el pescadito que quiere
          R(fx, fyy, 5, 3, "#7ec8e3"); R(fx + 5, fyy - 1, 1, 5, "#7ec8e3"); R(fx + 1, fyy + 1, 1, 1, "#2b1b4a");
        }
        if (pose === "duerme") {
          for (let k = 0; k < 3; k++) {
            const p = (c * 0.5 + k / 3) % 1;
            g.globalAlpha = 1 - p;
            tiny("Z", ox + Math.round(x) + 4 + Math.round(p * 8 + Math.sin(p * 6) * 2), fy + Math.round(y) - 12 - Math.round(p * 16), "#fff4e0");
          }
          g.globalAlpha = 1;
        }
      }
      dibujarTitulo();
    }

    // grupos de 2 a 4 motos que vienen de frente cada tanto
    const motos = [];
    let proximo = 3;
    const TANQUES = ["#c0392b", "#2c3e50", "#f1c40f", "#ecf0f1", "#16a085", "#8e44ad", "#d35400"];
    const CHAQUETAS = ["#1f2a44", "#7a1f1f", "#2e4a2e", "#3a3f4a", "#5b4636"];
    const CASCOS = ["#eeeef2", "#16161a", "#e74c3c", "#f1c40f", "#3498db"];
    function grupos(dt) {
      for (const m of motos) m.x -= dt * 110;
      while (motos.length && motos[0].x < -20) motos.shift();
      if (t < proximo) return;
      const n = 2 + Math.floor(Math.random() * 3), pick = (a) => a[Math.floor(Math.random() * a.length)];
      for (let k = 0; k < n; k++) {
        motos.push({ x: W + 70 + k * 68, tanque: pick(TANQUES), chaqueta: pick(CHAQUETAS), casco: pick(CASCOS), fase: Math.random() * 3 });
      }
      proximo = t + 8 + Math.random() * 6;
    }

    const quieto = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const loop = (now) => {
      raf = requestAnimationFrame(loop);
      if (now - last < 40) return; // ~25 cuadros por segundo: se siente retro
      const dt = Math.min(0.1, (now - (last || now)) / 1000);
      last = now;
      t += dt;
      dist += dt * 70;
      if (taller_) frameTaller();
      else { grupos(dt); frame(); }
    };
    document.fonts.load('16px "Press Start 2P"').finally(() => { titulo = null; if (quieto) (taller_ ? frameTaller : frame)(); });
    if (quieto) (taller_ ? frameTaller : frame)(); else raf = requestAnimationFrame(loop);

    const close = () => {
      cancelAnimationFrame(raf);
      removeEventListener("resize", resize);
      removeEventListener("keydown", esc);
      try { sessionStorage.setItem("hhh-" + tipo, "1"); } catch (e) { /* nada */ }
      document.body.style.overflow = "";
      box.classList.add("bye");
      setTimeout(() => box.remove(), 400);
    };
    const esc = (e) => { if (e.key === "Escape") close(); };
    btn.onclick = close;
    addEventListener("keydown", esc);
    btn.focus();
  }

  /* ---------------- estado del taller e inventario (hojas "Taller" e "Inventario") ---------------- */
  const taller = { estado: "Funcionando", recibe: true, desde: null, mensaje: "" };
  const matAgotado = (k) => C.materiales[k].colores.every((c) => c.agotado);
  const firstColor = (k) => Math.max(0, C.materiales[k].colores.findIndex((c) => !c.agotado));

  // días hábiles (sin domingos) desde hoy hasta que se vuelve a imprimir
  function diasHastaInicio() {
    if (!taller.desde) return 0;
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    let n = 0;
    while (d < taller.desde) { d.setDate(d.getDate() + 1); if (d.getDay() !== 0) n++; }
    return n;
  }

  function applyTaller(t) {
    if (!t) return;
    Object.assign(taller, {
      estado: t.estado || "Funcionando", recibe: t.recibe !== false, mensaje: t.mensaje || "",
      desde: t.desde ? new Date(t.desde + "T00:00:00") : null,
    });
    // inventario: si la hoja trae colores de un material, esa es la lista que se ofrece (en su orden)
    const filas = {};
    for (const r of t.inventario || []) {
      const k = Object.keys(C.materiales).find((x) => x.toLowerCase() === r.material.toLowerCase()
        || C.materiales[x].nombre.toLowerCase() === r.material.toLowerCase());
      if (k) (filas[k] = filas[k] || []).push(r);
    }
    const elegido = C.materiales[state.mat].colores[state.color];
    for (const [k, rows] of Object.entries(filas)) {
      const antes = C.materiales[k].colores;
      C.materiales[k].colores = rows.map((r) => {
        const prev = antes.find((c) => c.nombre.toLowerCase() === r.color.toLowerCase()) || {};
        return { nombre: r.color, hex: r.hex || prev.hex || "#9aa0a6", recargo: r.recargo ? r.recargo / 100 : prev.recargo || 0, agotado: !r.disponible };
      });
    }
    // lo que estaba elegido sigue elegido si hay; si no, el primer material y color disponibles
    if (matAgotado(state.mat)) state.mat = Object.keys(C.materiales).find((k) => !matAgotado(k)) || state.mat;
    const cols = C.materiales[state.mat].colores;
    const i = elegido ? cols.findIndex((c) => c.nombre === elegido.nombre && !c.agotado) : -1;
    state.color = i >= 0 ? i : firstColor(state.mat);
    if (Object.keys(filas).length) { state.pieceColors = {}; state.plateColors = {}; state.baseColor = state.color; }
    Object.keys(state.plateMat).forEach((i) => { if (matAgotado(state.plateMat[i])) delete state.plateMat[i]; });
    renderMaterials();
    renderTallerAviso();
    if (taller.estado === "Vacaciones") pantallaPixel("vacaciones");
    else if (taller.estado === "En mantenimiento") pantallaPixel("mantenimiento");
  }

  // aviso arriba de la portada y junto al botón de pedir
  function renderTallerAviso() {
    const futuro = diasHastaInicio() > 0, dia = futuro ? fmtDay(taller.desde) : "";
    const partes = [];
    if (taller.estado === "Vacaciones") partes.push("🌴 Estamos de vacaciones.");
    if (taller.estado === "En mantenimiento") partes.push("🔧 La impresora está en mantenimiento.");
    if (!taller.recibe) partes.push(`Por ahora no estamos recibiendo pedidos${futuro ? `; volvemos el ${dia}` : ""}.`);
    else if (futuro) partes.push(`${partes.length ? "Recibimos pedidos y empezamos" : "Empezamos"} a imprimir los pedidos nuevos el ${dia}.`);
    else if (partes.length) partes.push("Puedes cotizar y hacer tu pedido; te confirmamos la fecha por WhatsApp.");
    if (taller.mensaje) partes.push(taller.mensaje);
    document.querySelectorAll(".taller-aviso").forEach((el) => {
      el.hidden = !partes.length;
      el.textContent = partes.join(" ");
    });
    const btn = $("#wa-btn");
    btn.classList.toggle("off", !taller.recibe);
    btn.textContent = taller.recibe ? "Pedir por WhatsApp" : "Por ahora no recibimos pedidos";
  }

  function renderQueue() {
    const sec = $("#taller");
    if (!C.subida || !C.subida.url) { sec.hidden = true; return; }
    if (!queue.ok) {
      $("#q-sub").textContent = "No pudimos consultar la cola en este momento. Escríbenos por WhatsApp y te contamos.";
      return;
    }
    const P = C.produccion;
    const imprimiendo = queue.cola.filter((p) => p.estado === "Imprimiendo");
    const espera = queue.cola.filter((p) => p.estado === "En proceso");
    const inicio = Math.ceil((queue.horas * (1 + P.margen_fallas)) / P.horas_por_dia);
    let cuando = queue.horas <= 0 ? "Hoy" : inicio <= 1 ? "Mañana" : `En ~${inicio} días`;
    if (diasHastaInicio()) cuando = fmtDay(taller.desde).replace(/^\w/, (c) => c.toUpperCase());
    $("#q-sub").textContent = espera.length || imprimiendo.length
      ? "Trabajamos por turnos: cada pedido confirmado entra a la cola en orden de llegada."
      : "¡La impresora está libre! Tu pedido empieza a imprimirse en cuanto lo confirmes.";
    const horasImp = imprimiendo.reduce((a, p) => a + (p.horas || 0), 0);
    const stat = (n, t, sub = "") => `<div><span>${t}</span><b>${n}</b>${sub ? `<small>${sub}</small>` : ""}</div>`;
    $("#q-stats").innerHTML =
      stat(imprimiendo.length ? "Sí" : "No", "Imprimiendo ahora", imprimiendo.length ? `pedido de ~${fmtTime(horasImp)}` : "la impresora está disponible") +
      stat(espera.length ? `${espera.length} ${espera.length === 1 ? "turno" : "turnos"}` : "Ninguno", "Turnos en espera",
        espera.length ? `~${fmtTime(espera.reduce((a, p) => a + (p.horas || 0), 0))} de impresión` : "tu pedido va directo") +
      stat(cuando, "Tu pedido empezaría", "después de confirmarlo por WhatsApp");
  }

  // Consulta de un pedido por su número (el que llega en el mensaje de WhatsApp)
  const PASOS = ["Cotización", "En proceso", "Imprimiendo", "Listo", "Entregado"];
  const esc = (t) => String(t).replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));

  function trackOrder(raw) {
    const box = $("#q-result");
    const id = raw.trim().toUpperCase();
    box.hidden = !id;
    if (!id) return Promise.resolve();
    box.className = "q-result";
    box.textContent = "Consultando…";
    return fetchScript(`id=${encodeURIComponent(id)}`)
      .then((d) => {
        if (!d.ok || !d.pedido) {
          box.className = "q-result warn";
          box.innerHTML = `No encontramos el pedido <b>${esc(id)}</b>. Revisa el número que te llegó en el mensaje de WhatsApp o escríbenos.`;
          return;
        }
        renderOrder(d.pedido);
      })
      .catch(() => {
        box.className = "q-result warn";
        box.textContent = "No pudimos consultar en este momento. Escríbenos por WhatsApp.";
      });
  }

  function renderOrder(p) {
    const box = $("#q-result");
    const P = C.produccion;
    const paso = PASOS.indexOf(p.estado);
    const cerrado = p.estado === "No concretado";

    // mensaje según el estado (con el turno en la cola si está esperando)
    let msg = "";
    if (p.estado === "Cotización") msg = "📝 <b>Recibimos tu cotización.</b> Confírmala por WhatsApp para que entre a la cola de impresión.";
    else if (p.estado === "En proceso") {
      const i = queue.cola.findIndex((o) => o.id.toUpperCase() === p.id.toUpperCase());
      const antes = i > 0 ? queue.cola.slice(0, i).filter((o) => o.estado !== "Listo") : [];
      const h = antes.reduce((a, o) => a + (o.horas || 0), 0) * (1 + P.margen_fallas);
      const dias = Math.ceil(h / P.horas_por_dia);
      msg = `⏳ <b>Confirmado, en cola.</b> Eres el turno <b>${antes.length + 1}</b>. Empieza a imprimirse ${h <= 0 ? "hoy" : dias <= 1 ? "mañana" : `en unos ${dias} días`}.`;
    } else if (p.estado === "Imprimiendo") msg = `🖨 <b>¡Se está imprimiendo!</b> ~${fmtTime(p.horas)} de impresión en total.`;
    else if (p.estado === "Listo") msg = p.tipoEntrega && !/taller/i.test(p.tipoEntrega)
      ? "📦 <b>¡Tu pedido está listo!</b> Lo estamos preparando para el envío."
      : "📦 <b>¡Tu pedido está listo!</b> Escríbenos por WhatsApp para coordinar la entrega.";
    else if (p.estado === "Entregado") msg = "✅ <b>Pedido entregado.</b> ¡Gracias por confiar en nosotros!";
    else if (cerrado) msg = "Esta cotización no se concretó. Si quieres retomarla, escríbenos por WhatsApp.";

    const timeline = cerrado ? "" : `<ol class="q-steps">${PASOS.map((s, i) =>
      `<li class="${i < paso ? "done" : i === paso ? "now" : ""}"><span></span>${s}</li>`).join("")}</ol>`;
    const fecha = (iso) => (iso ? fmtDay(new Date(iso)) : "—");
    const row = (k, v) => (v ? `<div><dt>${k}</dt><dd>${v}</dd></div>` : "");
    const entregaTxt = [p.tipoEntrega || "Por definir", p.ciudad].filter(Boolean).map(esc).join(" · ");

    box.className = "q-result ok";
    box.innerHTML = `
      <div class="q-head"><span class="mono">${esc(p.id)}</span>${p.cliente ? `<span>Hola, ${esc(p.cliente.charAt(0).toUpperCase() + p.cliente.slice(1).toLowerCase())} 👋</span>` : ""}</div>
      ${timeline}
      <p class="q-msg">${msg}</p>
      <dl class="q-detail">
        ${row("Tu pedido", esc(p.archivos))}
        ${row("Material", esc(p.material))}
        ${row("Impresión", `${p.placas} ${p.placas === 1 ? "placa" : "placas"} · ${fmtG(p.peso)} · ~${fmtTime(p.horas)}`)}
        ${row("Entrega", entregaTxt)}
        ${row(p.estado === "Entregado" ? "Entregado" : "Entrega estimada", p.estado === "Entregado" ? "Sí" : fecha(p.entrega))}
        ${row("Cotizado el", fecha(p.fecha))}
        ${row("Total", money(p.total))}
        ${p.estado !== "Cotización" ? row("Abonado", money(p.abonado)) + row("Saldo pendiente", p.saldo > 0 ? `<b class="debe">${money(p.saldo)}</b>` : "Pagado ✓") : ""}
      </dl>`;
  }

  // Datos del pedido para la hoja de control (Google Sheets, ver apps-script/Code.gs)
  function buildOrder(r) {
    const d = new Date(), pad = (n) => String(n).padStart(2, "0");
    const id = `HHH-${String(d.getFullYear()).slice(2)}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
      `${pad(d.getHours())}${pad(d.getMinutes())}-${Math.random().toString(36).slice(2, 4).toUpperCase()}`;
    const q = state.qty;
    let material = r.materialTxt;
    if (state.acabado === "pintado") material += " · pintado a mano";
    if (state.led.on) material += " · LED";
    if (hardwareList().length) material += " · tornillería";
    const pzOrden = persoInfo();
    if (pzOrden) material += ` · personalizado «${pzOrden.texto}»`;
    const pres = C.embalaje.presentacion[state.presentacion];
    if (pres) material += ` · ${pres.nombre.toLowerCase()}`;
    if (q > 1) material += ` · ${q} unidades`;
    return {
      id, material,
      archivos: (state.sourceFiles || []).map((f) => f.name).join(", ") || state.model.name,
      placas: r.parts.length, peso: Math.round(r.grams * q), horas: Math.round(r.hours * q * 10) / 10,
      costo: Math.round(r.costoProd), total: r.total,
      ...Object.fromEntries(Object.entries(r.desglose).map(([k, v]) => [k, k === "kwh" ? Math.round(v * 100) / 100 : Math.round(v)])),
      entrega: addWorkdays(deliveryDays(r.hours * q)).toISOString(),
      tipoEntrega: { taller: "Recojo en el taller", bogota: "Domicilio en Bogotá", nacional: "Envío nacional" }[state.envio.modo] +
        (state.envio.modo === "nacional" ? ` (${(C.envio.zonas.find((z) => z.id === state.envio.zona) || {}).nombre || ""})` : ""),
    };
  }

  function registerOrder(o) {
    if (!C.subida || !C.subida.url) return;
    // no hace falta la respuesta: "no-cors" + keepalive llega aunque se abra WhatsApp
    fetch(C.subida.url, {
      method: "POST", mode: "no-cors", keepalive: true,
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ tipo: "pedido", ...o }),
    }).catch(() => {});
  }

  function sendWhatsApp(baseText, blob, fileName, opts = {}) {
    state.orderId = opts.order ? opts.order.id : null;
    if (!blob) {
      window.open(waLink(baseText), "_blank", "noopener");
      return;
    }
    // ventana de envío (computador y celular). La imagen se copia AHORA, mientras la
    // página tiene el foco (si primero se abre WhatsApp, el navegador ya no deja copiar).
    openShareDialog(baseText, blob, fileName, opts.files || [], opts.order || null);
  }

  function copyImage(blob) {
    if (!navigator.clipboard || !window.ClipboardItem) return Promise.reject(new Error("sin portapapeles"));
    const png = blob.type === "image/png" ? blob : toPng(blob);
    return navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
  }

  let shareUrl = null;
  function openShareDialog(baseText, blob, fileName, files, order) {
    // nombre y celular del cliente (se recuerdan en este navegador)
    const askClient = !!(order && C.subida && C.subida.url);
    $("#share-client").hidden = !askClient;
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem("cliente") || "{}"); } catch (e) { /* sin almacenamiento */ }
    state.client = state.client || saved;
    $("#share-name").value = state.client.nombre || "";
    $("#share-phone").value = state.client.celular || "";
    $("#share-name").oninput = (e) => { state.client.nombre = e.target.value.trim(); $("#share-name").classList.remove("missing"); };
    $("#share-phone").oninput = (e) => { state.client.celular = e.target.value.trim(); };
    // dirección de envío (solo si eligió domicilio o envío nacional)
    const askAddr = !!order && state.envio.modo !== "taller";
    $("#share-addr").hidden = !askAddr;
    if (askAddr && state.envio.modo === "bogota" && !state.client.ciudad) state.client.ciudad = "Bogotá";
    [["#addr-city", "ciudad"], ["#addr-line", "direccion"], ["#addr-extra", "indicaciones"]].forEach(([sel, k]) => {
      const el = $(sel);
      el.value = state.client[k] || "";
      el.classList.remove("missing");
      el.oninput = () => { state.client[k] = el.value.trim(); el.classList.remove("missing"); };
    });
    const notes = $("#share-notes");
    notes.value = state.notes || "";
    notes.oninput = () => { state.notes = notes.value; $("#notes").value = notes.value; };
    const dlg = $("#share");
    if (shareUrl) URL.revokeObjectURL(shareUrl);
    shareUrl = URL.createObjectURL(blob);
    $("#share-img").src = shareUrl;
    const dl = $("#share-dl");
    dl.href = shareUrl;
    dl.download = fileName;

    const imgFile = new File([blob], fileName, { type: blob.type });
    const mobileShare = matchMedia("(pointer: coarse)").matches && navigator.canShare && navigator.canShare({ files: [imgFile] });
    const waBtn = $("#share-wa");
    waBtn.textContent = mobileShare ? "Compartir en WhatsApp" : "Abrir WhatsApp";
    $("#share-copy").hidden = !!mobileShare;

    // estado del archivo del cliente
    const fileBox = $("#share-file");
    const names = files.map((f) => f.name).join(", ");
    let fileUrl = null, uploading = false, copied = false;
    const fileStep = () => {
      if (!files.length) return "";
      if (fileUrl) return `<li><b>✓ Tu archivo ya nos llegó</b> (va en el mensaje)</li>`;
      return `<li>Adjunta tu archivo <b>${names}</b> en el chat con el clip 📎</li>`;
    };
    const renderSteps = () => {
      const status = $("#share-status");
      if (mobileShare) {
        status.className = "share-status ok";
        status.innerHTML = `<ol class="steps-list">
            <li>Toca <b>Compartir en WhatsApp</b> y elige el chat de ${C.negocio.nombre}</li>
            ${fileStep()}
          </ol>`;
      } else {
        status.className = "share-status " + (copied ? "ok" : "fail");
        status.innerHTML = `<ol class="steps-list">
            ${copied ? `<li><b>✓ La imagen ya está copiada</b></li>` : `<li>Toca <b>Descargar</b> para guardar la imagen</li>`}
            <li>Toca <b>Abrir WhatsApp</b></li>
            <li>${copied ? `En el chat presiona <kbd>Ctrl</kbd> + <kbd>V</kbd> para pegar la imagen y envíala` : `En el chat adjunta la imagen con el clip 📎 y envíala`}</li>
            ${fileStep()}
          </ol>`;
      }
    };
    const setFileBox = (html, cls = "") => { fileBox.className = "share-file " + cls; fileBox.innerHTML = html; fileBox.hidden = !html; };
    setFileBox("");
    waBtn.disabled = false;
    if (files.length && C.subida && C.subida.url) {
      uploading = true;
      waBtn.disabled = true;
      const bar = () => setFileBox(`<span>Enviando tu archivo de forma privada…</span><i></i>`, "busy");
      setFileBox(`<span>Preparando tu archivo…</span><i></i>`, "busy");
      uploadOrder(files, composeText(baseText), bar).then((url) => {
        fileUrl = url;
        setFileBox(`✓ Recibimos tu archivo <b>${names}</b>`, "ok");
      }, (e) => {
        setFileBox(e.big
          ? `Tu archivo es muy pesado para enviarlo desde aquí: adjúntalo en el chat de WhatsApp.`
          : `No pudimos enviar tu archivo: adjúntalo en el chat de WhatsApp.`, "fail");
      }).finally(() => { uploading = false; waBtn.disabled = false; renderSteps(); });
    }

    renderSteps();
    dlg.hidden = false;
    if (!mobileShare) {
      copyImage(blob).then(() => { copied = true; renderSteps(); }, () => renderSteps());
      $("#share-copy").onclick = () => copyImage(blob).then(() => { copied = true; renderSteps(); }, () => renderSteps());
    }
    waBtn.onclick = () => {
      if (uploading) return;
      if (askClient && !state.client.nombre) {
        $("#share-name").classList.add("missing");
        $("#share-name").focus();
        return;
      }
      if (askAddr) {
        const falta = [["#addr-city", "ciudad"], ["#addr-line", "direccion"]].filter(([, k]) => !state.client[k]);
        if (falta.length) {
          falta.forEach(([sel]) => $(sel).classList.add("missing"));
          $(falta[0][0]).focus();
          return;
        }
      }
      if (order) {
        try { localStorage.setItem("cliente", JSON.stringify(state.client)); } catch (e) { /* sin almacenamiento */ }
        registerOrder({ ...order, cliente: state.client.nombre || "", celular: state.client.celular || "",
          ciudad: askAddr ? state.client.ciudad || "" : "", direccion: askAddr ? [state.client.direccion, state.client.indicaciones].filter(Boolean).join(" · ") : "",
          url: fileUrl || "", observaciones: (state.notes || "").trim(), detalle: composeText(baseText, fileUrl) });
      }
      if (mobileShare) {
        navigator.share({ files: [imgFile], text: composeText(baseText, fileUrl) }).catch((e) => {
          if (e.name !== "AbortError") window.open(waLink(baseText, fileUrl), "_blank", "noopener");
        });
        return;
      }
      const win = window.open(waLink(baseText, fileUrl), "_blank");
      if (win) win.opener = null;
      closeShareDialog();
      const pasos = [copied ? "pega la imagen de tu cotización con Ctrl + V" : "adjunta la imagen que descargaste"];
      if (files.length && !fileUrl) pasos.push("adjunta tu archivo con el clip 📎");
      toast(`📋 En el chat de WhatsApp ${pasos.join(", ")} y envía el mensaje.`, 15000);
    };
    waBtn.focus();
  }

  function closeShareDialog() {
    $("#share").hidden = true;
  }

  /* Ficha de la cotización: vista de cada placa con sus colores + datos y total.
     Todo es síncrono: compartir/copiar solo se permite en el mismo instante del clic. */
  function quoteImage(r) {
    const views = viewer.plateViews && viewer.plateViews.length ? viewer.plateViews : null;
    const active = r.parts; // solo las placas que se imprimen
    const n = views ? active.length : 1;
    const cols = n === 1 ? 1 : n <= 4 ? 2 : 3;
    const rows = Math.ceil(n / cols);
    const W = 1080, pad = 36, head = 210, foot = 64, gap = 16, info = 56;
    const tile = Math.floor((W - pad * 2 - (cols - 1) * gap) / cols);
    // servicios adicionales (LED, pintura, colores, ensamble, mínimo) para que la ficha cuadre con el total
    const icons = { led: "💡", color: "◐", material: "⇄", pintura: "🖌", ensamble: "✚", cambios: "◐", herrajes: "🔩", embalaje: "📦", presentacion: "🎁", exhibidor: "🏛", diseno: "✏", perso: "✍", envio: "🚚" };
    const extraRows = r.extras.map((e) => [icons[e.key] || "+", e.label, e.precio]);
    if (r.minimo > 0) extraRows.push(["$", "Ajuste a pedido mínimo", r.minimo]);
    const rowH = 46, extrasH = extraRows.length ? 56 + extraRows.length * rowH : 0;
    const tilesH = rows * (tile + info + gap);
    const H = head + tilesH + extrasH + foot;
    const cv = document.createElement("canvas");
    cv.width = W;
    cv.height = H;
    const g = cv.getContext("2d");
    const q = state.qty, s = r.s, sz = state.model.size;

    // fondo y encabezado
    g.fillStyle = "#08090c";
    g.fillRect(0, 0, W, H);
    g.fillStyle = "#c6ff3d";
    g.font = "700 46px 'Space Grotesk', sans-serif";
    g.fillText(C.negocio.nombre, pad, 70);
    g.fillStyle = "#8b909c";
    g.font = "400 22px 'JetBrains Mono', monospace";
    g.fillText(`Cotización · ${new Date().toLocaleDateString("es-CO")}`, pad, 104);
    g.fillStyle = "#eceef2";
    g.font = "500 26px 'Space Grotesk', sans-serif";
    g.fillText(`${state.model.name.length > 28 ? `${state.model.name.slice(0, 27)}…` : state.model.name} · ${r.materialTxt}`, pad, 148, W - pad * 2);
    g.fillStyle = "#8b909c";
    g.font = "400 20px 'JetBrains Mono', monospace";
    const dd = fmtDims([sz.x * s, sz.z * s, sz.y * s]);
    g.fillText(`${n > 1 ? `${n} placas · hasta ` : ""}${dd} · ${fmtG(r.grams * q)} · ${fmtTime(r.hours * q)}`, pad, 182);
    g.textAlign = "right";
    g.fillStyle = "#c6ff3d";
    g.font = "700 52px 'Space Grotesk', sans-serif";
    g.fillText(money(r.total), W - pad, 74);
    g.fillStyle = "#8b909c";
    g.font = "400 20px 'JetBrains Mono', monospace";
    g.fillText(q > 1 ? `${q} unidades` : "total estimado", W - pad, 104);
    g.textAlign = "left";

    // cada placa: se dibuja el 3D directo en su cuadro
    const rend = viewer.renderer;
    const prevRatio = rend.getPixelRatio();
    const prevSize = rend.getSize(new THREE.Vector2());
    rend.setPixelRatio(1);
    rend.setSize(tile, tile, false);
    const cam = new THREE.PerspectiveCamera(36, 1, 1, 20000);
    const visible = views ? views.map((v) => v.sub.visible) : null;
    if (views) views.forEach((v) => { if (v.label) v.label.visible = false; }); // la ficha pone sus propios títulos
    const dimsVisible = viewer.dimGroup ? viewer.dimGroup.visible : null;
    if (viewer.dimGroup) viewer.dimGroup.visible = false; // las cotas del visor no van en la ficha
    const printerVisible = viewer.printer.group.visible;
    for (let i = 0; i < n; i++) {
      const x = pad + (i % cols) * (tile + gap);
      const y = head + Math.floor(i / cols) * (tile + info + gap);
      const p = active[i];
      if (views) {
        const v = views[p.idx];
        views.forEach((o, k) => { o.sub.visible = k === p.idx; });
        const big = Math.max((p.b.x1 - p.b.x0) * s, p.h * s, (p.b.z1 - p.b.z0) * s, 60);
        const dist = Math.max(big * 2.1, 160);
        cam.position.set(v.ox + dist * 0.55, dist * 0.6, v.oz + dist * 0.7);
        cam.lookAt(v.ox, Math.min(p.h * s, 200) * 0.35, v.oz);
      } else {
        viewer.printer.group.visible = false;
        const big = Math.max(sz.x, sz.y, sz.z) * s;
        const dist = Math.max(big * 2.3, 60);
        cam.position.set(dist * 0.62, dist * 0.5 + sz.y * s * 0.3, dist * 0.72);
        cam.lookAt(0, sz.y * s * 0.42, 0);
      }
      rend.render(viewer.scene, cam);
      g.save();
      g.beginPath();
      g.roundRect(x, y, tile, tile + info, 18);
      g.fillStyle = "#11131a";
      g.fill();
      g.clip();
      g.drawImage(rend.domElement, 0, 0, tile, tile, x, y, tile, tile);
      g.restore();

      if (n > 1) {
        g.fillStyle = "#c6ff3d";
        g.font = "700 22px 'JetBrains Mono', monospace";
        g.fillText(`PLACA ${p.label || i + 1}${r.materiales > 1 ? ` · ${shortMat(p.mat)}` : ""}`, x + 16, y + 34);
      }
      const colors = [...new Map(p.r.pieces.map((pc) => [pc.color.hex, pc.color])).values()];
      colors.slice(0, 6).forEach((c, k) => {
        g.beginPath();
        g.arc(x + tile - 22 - k * 26, y + 26, 10, 0, Math.PI * 2);
        g.fillStyle = c.hex;
        g.fill();
        g.lineWidth = 2;
        g.strokeStyle = "rgba(255,255,255,.35)";
        g.stroke();
      });
      g.fillStyle = "#eceef2";
      g.font = `500 ${cols === 3 ? 17 : 20}px 'JetBrains Mono', monospace`;
      g.fillText(`${fmtG(p.r.grams * q)} · ${fmtTime(p.r.hours * q)}`, x + 14, y + tile + 36);
      g.textAlign = "right";
      g.fillStyle = "#c6ff3d";
      g.fillText(money(p.precio), x + tile - 14, y + tile + 36);
      g.textAlign = "left";
    }
    if (views) views.forEach((v, k) => { v.sub.visible = visible[k]; if (v.label) v.label.visible = true; });
    viewer.printer.group.visible = printerVisible;
    if (viewer.dimGroup) viewer.dimGroup.visible = dimsVisible;
    rend.setPixelRatio(prevRatio);
    rend.setSize(prevSize.x, prevSize.y, false);
    rend.render(viewer.scene, viewer.camera);

    g.fillStyle = "#8b909c";
    g.font = "400 18px 'JetBrains Mono', monospace";
    if (extraRows.length) {
      let y = head + tilesH + 8;
      g.fillStyle = "#8b909c";
      g.font = "600 18px 'JetBrains Mono', monospace";
      g.fillText("INCLUYE ADEMÁS", pad, y + 18);
      y += 34;
      for (const [icon, label, price] of extraRows) {
        g.fillStyle = "#11131a";
        g.beginPath();
        g.roundRect(pad, y, W - pad * 2, rowH - 8, 12);
        g.fill();
        g.font = "20px 'Space Grotesk', sans-serif";
        g.fillStyle = "#eceef2";
        g.fillText(`${icon}  ${label}`.slice(0, 78), pad + 16, y + 26);
        g.textAlign = "right";
        g.fillStyle = "#c6ff3d";
        g.font = "600 20px 'JetBrains Mono', monospace";
        g.fillText(money(price), W - pad - 16, y + 26);
        g.textAlign = "left";
        y += rowH;
      }
    }
    g.fillStyle = "#8b909c";
    g.font = "400 18px 'JetBrains Mono', monospace";
    g.fillText(`${C.maquina.nombre} · boquilla ${dec(state.nozzle)} mm · capa ${dec(layerHeight())} mm · relleno ${state.infill} % · estimación automática`, pad, H - 28);
    return dataUrlToBlob(cv.toDataURL("image/png"));
  }

  /* ---------------- catálogo con fotos y videos ---------------- */
  const isVideo = (src) => /\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(src);
  const slug = (txt) => txt.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");

  // Sin fotos: tres vistas 3D generadas con la "forma" del trabajo
  function makeThumbs(items) {
    const r = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    r.setSize(480, 480);
    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera(35, 1, 0.1, 50);
    cam.position.set(3.4, 2.4, 4.2);
    cam.lookAt(0, 0, 0);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x222233, 0.8));
    const l = new THREE.DirectionalLight(0xffffff, 1);
    l.position.set(3, 5, 4);
    scene.add(l);
    const rim = new THREE.DirectionalLight(0x7c5cff, 0.7);
    rim.position.set(-4, 1, -3);
    scene.add(rim);
    const angles = [[0.4, 0.6], [0.15, 2.3], [1.05, 4.1]];

    const lists = items.map((it) => {
      const media = (it.media && it.media.length ? it.media : it.imagen ? [it.imagen] : []).filter(Boolean);
      if (media.length) return media;
      const mesh = new THREE.Mesh(shapeGeometry(it.forma),
        new THREE.MeshStandardMaterial({ color: it.color, roughness: 0.4, metalness: 0.15, side: THREE.DoubleSide, flatShading: it.forma === "ico" }));
      scene.add(mesh);
      const urls = angles.map(([x, y]) => {
        mesh.rotation.set(x, y, 0);
        r.render(scene, cam);
        return r.domElement.toDataURL("image/png");
      });
      scene.remove(mesh);
      mesh.geometry.dispose();
      return urls;
    });
    r.dispose();
    return lists;
  }

  let catFilter = "Todos", gallery = [];
  const slideAt = new Map(); // trabajo → foto visible en la tarjeta

  function slideHTML(src, alt, inCard) {
    if (isVideo(src)) {
      return inCard
        ? `<div class="slide"><video src="${src}" muted loop playsinline preload="metadata"></video><span class="play" aria-hidden="true">▶</span></div>`
        : `<video src="${src}" controls autoplay playsinline></video>`;
    }
    return inCard ? `<div class="slide"><img src="${src}" alt="${alt}" loading="lazy" draggable="false"></div>` : `<img src="${src}" alt="${alt}">`;
  }

  function renderCatalog() {
    $("#cat-note").hidden = !C.catalogo.some((it) => it.ejemplo);
    const cats = ["Todos", ...new Set(C.catalogo.map((i) => i.categoria))];
    $("#cat-filters").replaceChildren(...cats.map((c) =>
      chip(c, c === catFilter, () => { catFilter = c; renderCatalog(); })
    ));
    $("#catalog").innerHTML = C.catalogo.map((it, i) => {
      if (catFilter !== "Todos" && it.categoria !== catFilter) return "";
      const base = C.materiales[it.material];
      // sin "desde": la pieza se muestra sin precio y el cliente pregunta por WhatsApp
      const precio = it.desde == null ? null : base ? roundTo(it.desde * (priceKg(it.material) / base.precio_kg), 500) : it.desde;
      const media = gallery[i] || [];
      const k = Math.min(slideAt.get(i) || 0, media.length - 1);
      const vids = media.filter(isVideo).length, fotos = media.length - vids;
      return `
        <article class="card" id="trabajo-${slug(it.nombre)}">
          <div class="card-media" data-i="${i}" role="button" tabindex="0" aria-label="Ver fotos de ${it.nombre}">
            <div class="track" style="transform:translateX(-${k * 100}%)">
              ${media.map((m, j) => slideHTML(m, `${it.nombre} ${j + 1}`, true)).join("")}
            </div>
            ${media.length > 1 ? `
            <button type="button" class="slide-btn prev" data-step="-1" aria-label="Foto anterior">‹</button>
            <button type="button" class="slide-btn next" data-step="1" aria-label="Foto siguiente">›</button>
            <div class="dots">${media.map((_, j) => `<span class="${j === k ? "on" : ""}"></span>`).join("")}</div>` : ""}
            ${it.media && it.media.length ? `<span class="count mono">${fotos ? `📷 ${fotos}` : ""}${vids ? ` 🎬 ${vids}` : ""}</span>` : ""}
            ${it.ejemplo ? `<span class="demo-tag mono">Ejemplo</span>` : ""}
          </div>
          <div class="card-body">
            <span class="card-tag mono">${it.categoria} · ${it.material}</span>
            <h3>${it.nombre}</h3>
            ${it.nota ? `<p class="card-note">${it.nota}</p>` : ""}
            <div class="card-foot">
              <span class="card-price">${precio == null ? "A consultar" : `desde ${money(precio)}`}</span>
              <button type="button" class="btn btn-ghost btn-sm" data-order="${i}">${precio == null ? "Preguntar" : "Pedir"}</button>
            </div>
          </div>
        </article>`;
    }).join("");
  }

  function setSlide(i, k) {
    const media = gallery[i] || [];
    if (!media.length) return;
    k = (k + media.length) % media.length;
    slideAt.set(i, k);
    const box = document.querySelector(`.card-media[data-i="${i}"]`);
    if (!box) return;
    box.querySelector(".track").style.transform = `translateX(-${k * 100}%)`;
    box.querySelectorAll(".dots span").forEach((d, j) => d.classList.toggle("on", j === k));
    box.querySelectorAll("video").forEach((v) => v.pause());
  }

  // imagen para adjuntar al pedido (la foto visible o la primera que no sea video)
  const mediaBlobs = new Map();
  function prefetchMedia(i) {
    const media = gallery[i] || [];
    const src = [media[slideAt.get(i) || 0], ...media].find((m) => m && !isVideo(m));
    if (!src || mediaBlobs.has(src)) return src;
    if (src.startsWith("data:")) mediaBlobs.set(src, dataUrlToBlob(src));
    else fetch(src).then((r) => r.blob()).then((b) => mediaBlobs.set(src, b)).catch(() => {});
    return src;
  }

  function orderWork(i) {
    const it = C.catalogo[i];
    const src = prefetchMedia(i);
    const link = `${location.origin}${location.pathname}#trabajo-${slug(it.nombre)}`;
    const text = `¡Hola, ${C.negocio.nombre}! Me interesa «${it.nombre}» (${it.material}) de tus trabajos.${it.desde == null ? " ¿Qué precio tiene?" : ""}${it.nota ? `\n(${it.nota})` : ""}\n${link}`;
    sendWhatsApp(text, (src && mediaBlobs.get(src)) || null, `${slug(it.nombre)}.png`);
  }

  /* visor a pantalla completa */
  const lb = { i: 0, k: 0 };
  function openLightbox(i, k = 0) {
    lb.i = i;
    lb.k = k;
    $("#lightbox").hidden = false;
    document.body.style.overflow = "hidden";
    renderLightbox();
    $("#lb-close").focus();
  }
  function closeLightbox() {
    $("#lightbox").hidden = true;
    document.body.style.overflow = "";
    $("#lb-stage").innerHTML = "";
  }
  function renderLightbox() {
    const it = C.catalogo[lb.i], media = gallery[lb.i] || [];
    lb.k = (lb.k + media.length) % media.length;
    $("#lb-stage").innerHTML = slideHTML(media[lb.k], `${it.nombre} ${lb.k + 1}`, false);
    $("#lb-title").textContent = it.nombre;
    $("#lb-count").textContent = `${lb.k + 1} / ${media.length}`;
    $("#lb-thumbs").innerHTML = media.length > 1 ? media.map((m, j) => `
      <button type="button" class="${j === lb.k ? "on" : ""}" data-k="${j}" aria-label="Ver ${j + 1}">
        ${isVideo(m) ? `<span>▶</span>` : `<img src="${m}" alt="">`}
      </button>`).join("") : "";
    const multi = media.length > 1;
    $("#lb-prev").hidden = $("#lb-next").hidden = !multi;
    setSlide(lb.i, lb.k);
    prefetchMedia(lb.i);
  }

  function initCatalog() {
    const cat = $("#catalog");
    let start = null;
    cat.addEventListener("click", (e) => {
      const order = e.target.closest("[data-order]");
      if (order) return orderWork(+order.dataset.order);
      const box = e.target.closest(".card-media");
      if (!box) return;
      const i = +box.dataset.i;
      const step = e.target.closest("[data-step]");
      if (step) return setSlide(i, (slideAt.get(i) || 0) + +step.dataset.step);
      if (box.dataset.swiped) { delete box.dataset.swiped; return; }
      openLightbox(i, slideAt.get(i) || 0);
    });
    cat.addEventListener("keydown", (e) => {
      const box = e.target.closest(".card-media");
      if (box && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openLightbox(+box.dataset.i, slideAt.get(+box.dataset.i) || 0); }
    });
    // deslizar con el dedo en la tarjeta
    cat.addEventListener("pointerdown", (e) => {
      const box = e.target.closest(".card-media");
      if (box) start = { box, x: e.clientX };
    });
    cat.addEventListener("pointerup", (e) => {
      if (!start) return;
      const dx = e.clientX - start.x;
      if (Math.abs(dx) > 40) {
        start.box.dataset.swiped = "1";
        const i = +start.box.dataset.i;
        setSlide(i, (slideAt.get(i) || 0) + (dx < 0 ? 1 : -1));
      }
      start = null;
    });
    // videos de la tarjeta: se reproducen al pasar el mouse; preparar la imagen del pedido
    cat.addEventListener("pointerover", (e) => {
      const box = e.target.closest(".card-media");
      if (!box) return;
      prefetchMedia(+box.dataset.i);
      const v = box.querySelectorAll(".slide")[slideAt.get(+box.dataset.i) || 0]?.querySelector("video");
      if (v) v.play().catch(() => {});
    });
    cat.addEventListener("pointerout", (e) => {
      const box = e.target.closest(".card-media");
      if (box && !box.contains(e.relatedTarget)) box.querySelectorAll("video").forEach((v) => v.pause());
    });

    $("#lb-close").onclick = closeLightbox;
    $("#share-close").onclick = closeShareDialog;
    $("#share").addEventListener("click", (e) => { if (e.target.id === "share") closeShareDialog(); });
    addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#share").hidden) closeShareDialog(); });
    $("#lb-prev").onclick = () => { lb.k--; renderLightbox(); };
    $("#lb-next").onclick = () => { lb.k++; renderLightbox(); };
    $("#lb-order").onclick = () => orderWork(lb.i);
    $("#lb-thumbs").addEventListener("click", (e) => {
      const b = e.target.closest("[data-k]");
      if (b) { lb.k = +b.dataset.k; renderLightbox(); }
    });
    $("#lightbox").addEventListener("click", (e) => { if (e.target.id === "lightbox") closeLightbox(); });
    let lbStart = null;
    $("#lb-stage").addEventListener("pointerdown", (e) => { lbStart = e.clientX; });
    $("#lb-stage").addEventListener("pointerup", (e) => {
      if (lbStart == null) return;
      const dx = e.clientX - lbStart;
      lbStart = null;
      if (Math.abs(dx) > 50) { lb.k += dx < 0 ? 1 : -1; renderLightbox(); }
    });
    addEventListener("keydown", (e) => {
      if ($("#lightbox").hidden) return;
      if (e.key === "Escape") closeLightbox();
      else if (e.key === "ArrowLeft") { lb.k--; renderLightbox(); }
      else if (e.key === "ArrowRight") { lb.k++; renderLightbox(); }
    });

    // enlace directo a un trabajo (el que va en el mensaje de WhatsApp)
    const m = location.hash.match(/^#trabajo-(.+)$/);
    if (m) {
      const i = C.catalogo.findIndex((it) => slug(it.nombre) === m[1]);
      if (i >= 0) {
        document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: "center" });
        openLightbox(i, 0);
      }
    }
  }

  /* ---------------- mis diseños ---------------- */
  // la vista liviana se carga en el cotizador y luego se le ponen las medidas del original
  function applyDesign(model, d) {
    const S = C.soportes;
    model.design = d; // el cotizador suma el valor del diseño
    for (const pc of model.pieces) {
      const m = d.medidas.find((x) => x.nombre === pc.name);
      if (m) Object.assign(pc, { volume: m.vol, area: m.area, supVol: m.supVol, supArea: m.supArea, ...(m.base ? { base: m.base } : {}) });
    }
    for (const k of ["volume", "area", "supVol", "supArea"]) model[k] = model.pieces.reduce((a, pc) => a + pc[k], 0);
    state.supports = model.supVol * S.densidad + model.supArea * S.contacto_mm > 800;
    $("#supports").checked = state.supports;
    // material y colores sugeridos (si están disponibles en el inventario)
    if (C.materiales[d.material] && !matAgotado(d.material)) state.mat = d.material;
    const cols = C.materiales[state.mat].colores;
    const idx = (names) => [].concat(names).map((n) => cols.findIndex((c) => c.nombre === n && !c.agotado)).find((i) => i >= 0);
    state.color = firstColor(state.mat);
    const pinta = model.pieces.map((pc, j) => [j, idx((d.colores || {})[pc.name] || [])]).filter(([, i]) => i != null && i !== state.color);
    state.acabado = pinta.length ? "multi" : "uno";
    state.baseColor = state.color;
    pinta.forEach(([j, i]) => { state.pieceColors[`0:${j}`] = i; });
    renderMaterials();
    renderFinish();
  }

  function loadDesign(i) {
    const d = C.disenos[i];
    $("#cotizador").scrollIntoView({ behavior: "smooth" });
    showLoader("Cargando diseño…", null, d.nombre);
    fetch(d.vista).then((r) => r.arrayBuffer()).then((buf) => read3MF(buf, d.nombre)).then((res) => {
      state.sourceFiles = []; // es un diseño nuestro: el cliente no envía archivo
      state.multi = null;
      state.designPend = d;
      finishLoad(res, `${d.nombre} (diseño HHH3D)`);
    }).catch((e) => failLoad(e, "3mf"));
  }

  // tarjetas con visor 3D propio: se arma al verse en pantalla y gira solo hasta que lo toquen
  function renderDesigns() {
    const list = C.mostrar_disenos ? C.disenos || [] : [];
    // la sección y su enlace del menú tienen display propio: se ocultan por estilo
    [$("#disenos"), ...document.querySelectorAll('a[href="#disenos"]')].forEach((el) => { el.style.display = list.length ? "" : "none"; });
    $("#designs").innerHTML = list.map((d, i) => `
      <article class="card design">
        <div class="design-view" data-i="${i}"><canvas></canvas><span class="design-hint mono">↻ arrastra para girar</span></div>
        <div class="card-body">
          <span class="card-tag mono">Diseño HHH3D · ${d.material} · <span data-dims="${i}">…</span></span>
          <h3>${d.nombre}</h3>
          <p class="design-desc">${d.desc}</p>
          <div class="card-foot">
            <span class="card-price" data-price="${i}"></span>
            <button type="button" class="btn btn-sm" data-design="${i}">Imprimir este diseño</button>
          </div>
        </div>
      </article>`).join("");
    $("#designs").querySelectorAll("[data-design]").forEach((b) => { b.onclick = () => loadDesign(+b.dataset.design); });
    const io = new IntersectionObserver((ents) => ents.forEach((en) => {
      const box = en.target;
      if (en.isIntersecting && !box.dataset.ready) { box.dataset.ready = "1"; designViewer(box, list[+box.dataset.i]); }
      if (box.view) box.view.visible = en.isIntersecting;
    }), { rootMargin: "200px" });
    $("#designs").querySelectorAll(".design-view").forEach((b) => io.observe(b));
    list.forEach((d, i) => { $(`[data-price="${i}"]`).textContent = designPrice(d); });
  }

  // precio "desde": el diseño en el color más económico, con la misma fórmula del cotizador
  function designPrice(d) {
    const K = C.costos, P = C.impresion, mat = C.materiales[d.material], noz = C.boquillas.find((b) => b.defecto);
    const lw = noz.d * 1.05, capa = noz.capas[1], S = C.soportes;
    let pr = 0;
    for (const m of d.medidas) {
      const shell = Math.min(m.vol, m.area * P.perimetros * lw);
      pr += shell + (m.vol - shell) * 0.2 + m.supVol * S.densidad + m.supArea * S.contacto_mm;
    }
    const g = (pr / 1000) * mat.densidad;
    const flow = Math.min(capa * lw * noz.velocidad, P.flujo_max_mm3_s) * P.eficiencia;
    const h = pr / flow / 3600;
    const fil = (g / 1000) * priceKg(d.material), luz = h * (C.energia.potencia_w / 1000) * C.energia.precio_kwh, maq = h * machineHour();
    const obra = ((K.min_preparacion + (C.soportes.min_retirar || 0)) / 60) * K.mano_obra_hora;
    const costo = fil + luz + maq + obra + (fil + luz + maq) * K.margen_fallos;
    const imp = Math.max(K.pedido_minimo, roundTo(costo * (1 + K.margen_ganancia), K.redondeo));
    const E = C.embalaje, cm = d.largo_cm || 0;
    const caja = E.tamanos.find((t) => cm <= t.hasta_cm) || E.tamanos[E.tamanos.length - 1];
    const emb = roundTo(caja.precio * (1 + E.margen) + (caja.min / 60) * K.mano_obra_hora * (1 + K.margen_ganancia), K.redondeo);
    // estimado rápido: se deja un 5 % abajo y en miles para que nunca supere lo que da el cotizador
    return `desde ${money(Math.floor(((imp + emb + (d.valor_diseno || 0)) * 0.95) / 1000) * 1000)}`;
  }

  function designViewer(box, d) {
    const canvas = box.querySelector("canvas");
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(35, 1, 1, 5000);
    // luz más fuerte que en el cotizador: el filamento negro debe verse sobre el fondo oscuro
    scene.add(new THREE.HemisphereLight(0xffffff, 0x50566a, 1.3));
    const key = new THREE.DirectionalLight(0xffffff, 1);
    key.position.set(1, 2, 1.5);
    const rim = new THREE.DirectionalLight(0x9db4ff, 0.7);
    rim.position.set(-1.5, 1, -1.2);
    scene.add(key, rim);
    const controls = new THREE.OrbitControls(camera, canvas);
    controls.enableDamping = true;
    controls.autoRotate = true;
    controls.autoRotateSpeed = 1.6;
    controls.addEventListener("start", () => { controls.autoRotate = false; box.querySelector(".design-hint").hidden = true; });
    const view = { visible: true };
    box.view = view;
    fetch(d.vista).then((r) => r.arrayBuffer()).then((buf) => {
      const res = parse3MFBuffer(buf, C.maquina.volumen_mm, () => {});
      const pl = res.plates[0];
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(pl.positions, 3));
      geo.rotateX(-Math.PI / 2);
      geo.computeVertexNormals();
      geo.computeBoundingBox();
      const bb = geo.boundingBox, size = new THREE.Vector3(), center = new THREE.Vector3();
      bb.getSize(size);
      bb.getCenter(center);
      geo.translate(-center.x, -bb.min.y, -center.z);
      const cols = C.materiales[d.material].colores;
      const hex = (names) => (cols.find((c) => [].concat(names || []).includes(c.nombre) && !c.agotado) || cols[firstColor(d.material)] || cols[0]).hex;
      pl.pieces.forEach((pc) => geo.addGroup(pc.start * 3, pc.count * 3, pl.pieces.indexOf(pc)));
      const mats = pl.pieces.map((pc) => new THREE.MeshStandardMaterial({ color: hex((d.colores || {})[pc.name]), roughness: 0.5, metalness: 0.05 }));
      scene.add(new THREE.Mesh(geo, mats));
      const grid = new THREE.GridHelper(Math.max(size.x, size.z) * 1.6, 16, 0x4a505e, 0x2d313b);
      scene.add(grid);
      const r = size.length() * 0.62;
      camera.position.set(r * 1.1, r * 0.8, r * 1.3);
      controls.target.set(0, size.y * 0.4, 0);
      $(`[data-dims="${box.dataset.i}"]`).textContent = fmtDims([size.x, size.z, size.y]);
      d.largo_cm = Math.max(size.x, size.y, size.z) / 10;
      $(`[data-price="${box.dataset.i}"]`).textContent = designPrice(d);
    }).catch(() => { box.classList.add("err"); });
    const resize = () => {
      const w = box.clientWidth, h = box.clientHeight;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    new ResizeObserver(resize).observe(box);
    resize();
    (function loop() {
      if (view.visible) { controls.update(); renderer.render(scene, camera); }
      requestAnimationFrame(loop);
    })();
  }

  /* ---------------- materiales y ticker ---------------- */
  function renderMaterialCards() {
    const labels = { resistencia: "Resistencia", flexibilidad: "Flexibilidad", temperatura: "Temperatura", detalle: "Detalle" };
    $("#materials").innerHTML = Object.values(C.materiales).map((m, i) => {
      const key = Object.keys(C.materiales)[i];
      return `
        <div class="mat">
          <h3>${m.nombre}<small class="taller-only">${money(priceKg(key))}/kg</small></h3>
          <p>${m.desc}</p>
          ${m.nota ? `<p class="mat-note">⚠ ${m.nota}</p>` : ""}
          ${Object.entries(m.props).map(([k, v]) => `<div class="bar"><span>${labels[k]}</span><i style="--v:${v * 20}%"></i></div>`).join("")}
        </div>`;
    }).join("");

    const fecha = state.trmFecha ? ` del ${state.trmFecha}` : "";
    $("#price-note").classList.add("taller-only");
    $("#price-note").textContent =
      `Los precios por kilo se ajustan solos con el dólar (TRM ${cop(state.trm)}${fecha}, fuente: ${state.trmFuente}). ` +
      `Precios de filamento y energía actualizados automáticamente el ${C.precios_revisados}.`;
  }

  function renderTicker() {
    const delta = (state.trm / C.trm.referencia - 1) * 100;
    const arrow = delta >= 0 ? `<span class="up">▲ ${dec(delta, 1)} %</span>` : `<span class="down">▼ ${dec(Math.abs(delta), 1)} %</span>`;
    const items = [
      `<span>USD/COP <b>${cop(state.trm)}</b> ${arrow}</span>`,
      `<span>ENERGÍA ESTRATO ${C.energia.estrato || ""} <b>${cop(C.energia.precio_kwh)}/kWh</b></span>`,
      ...Object.entries(C.materiales).map(([k, m]) => `<span>${m.nombre} <b>${money(priceKg(k))}/kg</b></span>`),
      `<span>MÁQUINA <b>${C.maquina.nombre.toUpperCase()}</b></span>`,
      `<span>ÁREA MÁX <b>${C.maquina.volumen_mm.join("×")} mm</b></span>`,
      `<span>ENVÍOS <b>TODA COLOMBIA</b></span>`,
    ].join("");
    const publicItems = [
      `<span>IMPRESIÓN EN <b>${C.maquina.nombre.toUpperCase()}</b></span>`,
      `<span>MATERIALES <b>${Object.values(C.materiales).map((m) => m.nombre.split(" ")[0]).join(" · ")}</b></span>`,
      `<span>PIEZAS HASTA <b>${C.maquina.volumen_mm.map((v) => dec(v / 10)).join(" × ")} CM</b> · MÁS GRANDES POR PARTES</span>`,
      `<span>MULTICOLOR Y <b>PINTADO A MANO</b></span>`,
      `<span>COTIZA <b>AL INSTANTE</b> CON TU STL O 3MF</span>`,
      `<span>ENVÍOS A <b>TODA COLOMBIA</b></span>`,
    ].join("");
    const shown = TALLER ? items : publicItems;
    $("#ticker-track").innerHTML = shown + shown; // duplicado para el bucle continuo
  }

  function renderPrices() {
    renderMaterialCards();
    renderTicker();
    renderCatalog();
    renderDesigns();
    update();
  }

  /* ---------------- tema claro / oscuro ---------------- */
  function initTheme() {
    const btn = $("#theme-btn");
    const paint = () => {
      const light = document.documentElement.dataset.theme === "light";
      btn.textContent = light ? "🌙" : "☀";
      btn.setAttribute("aria-label", light ? "Cambiar a tema oscuro" : "Cambiar a tema claro");
    };
    btn.onclick = () => {
      const t = document.documentElement.dataset.theme === "light" ? "dark" : "light";
      document.documentElement.dataset.theme = t;
      try { localStorage.setItem("tema", t); } catch (e) { /* sin almacenamiento */ }
      paint();
    };
    paint();
  }

  /* ---------------- moneda ---------------- */
  function initCurrency() {
    try {
      if (localStorage.getItem("moneda") === "USD") state.currency = "USD";
    } catch (e) { /* almacenamiento no disponible: queda en pesos */ }
    const btns = document.querySelectorAll("[data-cur]");
    const paint = () => btns.forEach((b) => {
      b.classList.toggle("active", b.dataset.cur === state.currency);
      b.setAttribute("aria-pressed", b.dataset.cur === state.currency);
    });
    btns.forEach((b) => (b.onclick = () => {
      state.currency = b.dataset.cur;
      try { localStorage.setItem("moneda", state.currency); } catch (e) { /* sin almacenamiento */ }
      paint();
      renderPrices();
    }));
    paint();
  }

  // Menú del celular: el botón ☰ abre los enlaces; se cierra al elegir uno, tocar fuera o con Esc.
  // En pantallas angostas el tema, la moneda y "Sube tu archivo" se pasan adentro del menú.
  function initMenu() {
    const btn = $("#menu-btn"), links = $("#nav-links"), right = document.querySelector(".nav-right");
    const tools = document.createElement("div");
    tools.className = "menu-tools";
    const items = [$("#theme-btn"), right.querySelector(".currency"), right.querySelector(".btn")];
    const mq = matchMedia("(max-width: 900px)");
    const place = () => {
      if (mq.matches) { tools.append(...items); links.append(tools); }
      else { right.prepend(...items); tools.remove(); }
    };
    mq.addEventListener("change", place);
    place();
    const set = (open) => {
      links.classList.toggle("open", open);
      btn.setAttribute("aria-expanded", open);
      btn.setAttribute("aria-label", open ? "Cerrar menú" : "Abrir menú");
      btn.textContent = open ? "✕" : "☰";
    };
    btn.onclick = (e) => { e.stopPropagation(); set(!links.classList.contains("open")); };
    links.addEventListener("click", (e) => { if (e.target.closest("a")) set(false); });
    document.addEventListener("click", (e) => { if (!links.contains(e.target)) set(false); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") set(false); });
  }

  /* ---------------- arranque ---------------- */
  bindTexts();
  initCurrency();
  initTheme();
  initMenu();
  initHero();
  initViewer();
  initForm();
  gallery = makeThumbs(C.catalogo);
  initCatalog();
  renderPrices();
  loadDailyPrices().then(renderPrices).then(loadTRM).then(renderPrices);
  renderQueue();
  loadQueue();
  try { const ult = localStorage.getItem("mi_pedido"); if (ult) $("#q-id").value = ult; } catch (e) { /* sin almacenamiento */ }
  // al consultar, se pide la cola fresca (por si acabas de cambiar el estado en la hoja)
  $("#q-track").onsubmit = (e) => {
    e.preventDefault();
    const box = $("#q-result");
    box.hidden = false;
    box.className = "q-result";
    box.textContent = "Consultando…";
    loadQueue().then(() => trackOrder($("#q-id").value));
    try { localStorage.setItem("mi_pedido", $("#q-id").value.trim()); } catch (err) { /* sin almacenamiento */ }
  };
  setInterval(loadQueue, 2 * 60 * 1000); // refrescar la cola cada 2 minutos
})();
