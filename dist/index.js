import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
import * as React from 'react';
import CrazyGLWrapper, { useContent, useHeroAnimationFrame, useHeroReady, } from '@crazygl/core';
import metadata from './metadata.json';
import './style.css';
/* ─────────────────────────────────────────────────────────────────────────
   Logo Inside a Crystal — ray-marched rounded-cube prism with an inner
   emissive logo plane.

   PHYSICS
     - Crystal geometry: rounded-box SDF (iq's sdRoundBox) — sharp cube
       with a small rounding radius on edges/corners. World-space.

     - Per-channel IOR refraction at the entry face (Snell's law applied
       through GLSL's refract() with eta = 1/IOR_channel).  Each colour
       channel uses a slightly different IOR — at default dispersion=0.08,
       IORs are (R=1.42, G=1.50, B=1.58). At dispersion=0.05 these match
       real crown glass; >0.15 = exaggerated.

     - Inside the crystal, each per-channel refracted ray marches forward
       until it either hits the inner logo plane (XY plane at cube-local
       z=0) OR the back face. Logo plane → emit logoEmission * presence.
       Back face → refract out and read a procedural sky/caustic floor.

     - Caustics: stacked sin networks with FBM warp, projected on a
       virtual floor plane y=-1. Per skill catalog.

     - Schlick Fresnel rim + tight Blinn-Phong specular from a sun.

     - Beer-Lambert absorption proportional to crystal travel — tints the
       bg seen through the crystal.

     - Slow Y rotation rotates the cube AND the logo plane together.

   REFERENCE
     - Inigo Quilez sdRoundBox + tetrahedral normals:
       iquilezles.org/articles/distfunctions
     - Skill catalog: glass refraction, caustics, HDRI rules.
     - hero-crystal-refraction in this repo (same per-channel CA trick,
       octahedron SDF instead of rounded box).

   COORDINATE SPACES
     fragCoord  - gl_FragCoord.xy, pixel coords, origin bottom-left
     fragUV     - aspect-corrected centred [-aspect/2..aspect/2] x [-0.5..0.5]
     world      - camera at (0, 0.55, 4.0), looking at origin; crystal at
                  (centerX*1.6, 0, 0); floor at y=-1
     cube       - cube-local frame after R^T(p - centre); axis-aligned
     u_input    - 0..1 pointer (Y flipped, bottom-left origin)
   ───────────────────────────────────────────────────────────────────────── */
const VERT = `#version 300 es
in vec2 a_position;
void main() { gl_Position = vec4(a_position, 0.0, 1.0); }`;
const FRAG = `#version 300 es
precision highp float;
out vec4 outColor;

// Coordinate spaces:
//   fragCoord  - gl_FragCoord.xy
//   fragUV     - aspect-corrected centred [-aspect/2..aspect/2] x [-0.5..0.5]
//   world      - origin centred; camera at (0, 0.55, 4.0); crystal at
//                (centerX*1.6, 0, 0); floor plane at y = -1.
//   cube       - cube-local frame after rotating into the cube's axes
//   u_input    - runtime pointer 0..1 (JS flips Y)

uniform sampler2D u_logo;
uniform vec2  u_resolution;
uniform vec2  u_logoSize;
uniform float u_time;
uniform vec2  u_input;
uniform float u_inputActive;

uniform vec3  u_bgTop;
uniform vec3  u_bgBottom;
uniform float u_vignette;
uniform vec3  u_emit;
uniform float u_emitMul;
uniform float u_size;
uniform float u_round;
uniform float u_centerX;
uniform float u_rotY;
uniform float u_tiltX;
uniform float u_ior;
uniform float u_disp;
uniform float u_fres;
uniform float u_spec;
uniform vec3  u_absorb;
uniform float u_caustic;
uniform vec3  u_causticCol;
uniform float u_bloom;
uniform float u_parallax;

// ─── SDF helpers ──────────────────────────────────────────────────────
float sdRoundBox(vec3 p, vec3 b, float r) {
	vec3 q = abs(p) - b + vec3(r);
	return length(max(q, 0.0)) + min(max(max(q.x, q.y), q.z), 0.0) - r;
}

mat3 rotY(float a) { float c=cos(a),s=sin(a); return mat3(c,0.0,-s, 0.0,1.0,0.0, s,0.0,c); }
mat3 rotX(float a) { float c=cos(a),s=sin(a); return mat3(1.0,0.0,0.0, 0.0,c,s, 0.0,-s,c); }

// Multi-step non-linear hash for noise (NOT fract(sin)).
float h21(vec2 p) {
	p = fract(p * vec2(123.34, 456.21));
	p += dot(p, p + 45.32);
	return fract(p.x * p.y);
}
float vNoise(vec2 p) {
	vec2 i = floor(p), f = fract(p);
	vec2 u = f * f * (3.0 - 2.0 * f);
	return mix(mix(h21(i), h21(i + vec2(1, 0)), u.x),
	           mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), u.x), u.y);
}
float fbm(vec2 p) {
	float v = 0.0, a = 0.5;
	for (int i = 0; i < 3; i++) {
		v += a * vNoise(p);
		p = p * 2.05 + vec2(11.0, -7.0);
		a *= 0.55;
	}
	return v;
}

vec4 sampleLogoUV(vec2 uv) {
	if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return vec4(0.0);
	return texture(u_logo, uv);
}

// Caustic projection on the floor — stacked sin networks with FBM warp.
// Per skill catalog: low-frequency caustics look tiled; FBM warp breaks
// the grid. Brightness is radially concentrated under the crystal so
// the floor reads as "light from the prism" rather than a tiled bg.
float caustic(vec2 p, float t) {
	// Radial early-out — bg fragments far from the crystal get a flat
	// value (essentially the bgBottom colour). Saves the FBM + sin work.
	float r2 = dot(p, p);
	if (r2 > 60.0) return 0.0;
	vec2 warp = vec2(fbm(p * 0.85 + t * 0.07), fbm(p * 0.85 - t * 0.07)) * 0.7;
	vec2 q = p + warp;
	float c1 = pow(max(sin(q.x * 3.4 + t * 0.55) * sin(q.y * 4.1 - t * 0.31), 0.0), 5.0);
	float c2 = pow(max(sin((q.x + q.y) * 2.6 + t * 0.42) * sin((q.x - q.y) * 3.3 - t * 0.48), 0.0), 5.0);
	float radial = exp(-r2 * 0.03);
	return clamp((c1 + c2) * (0.5 + 0.7 * radial), 0.0, 2.5);
}

// Procedural sky behind the crystal — vertical gradient + a soft sun disc.
// NO horizontal continuous structure (per skill HDRI rules).
vec3 skyGradient(vec3 rd) {
	float t = clamp(rd.y * 0.5 + 0.5, 0.0, 1.0);
	vec3 g = mix(u_bgBottom, u_bgTop, smoothstep(0.0, 1.0, t));
	vec3 sunDir = normalize(vec3(0.6, 0.7, 0.4));
	float s = max(0.0, dot(rd, sunDir));
	g += vec3(1.0, 0.94, 0.86) * pow(s, 80.0) * 0.9;
	g += vec3(0.9, 0.85, 0.95) * pow(s, 12.0) * 0.18;
	return g;
}

// Background AT a world-space point + direction. Floor at y=-1 gets caustic.
vec3 sampleBG(vec3 ro, vec3 rd, float t) {
	if (rd.y < -0.001) {
		float tFloor = (-1.0 - ro.y) / rd.y;
		if (tFloor > 0.0 && tFloor < 30.0) {
			vec3 p = ro + rd * tFloor;
			float c = caustic(p.xz * 1.0, t);
			vec3 floorCol = mix(u_bgBottom * 0.7, u_causticCol, clamp(c * u_caustic, 0.0, 1.0));
			float fog = clamp(tFloor / 18.0, 0.0, 1.0);
			return mix(floorCol, skyGradient(rd), fog);
		}
	}
	return skyGradient(rd);
}

// Intersect cube-local plane z=0.
float intersectLogoPlane(vec3 ro_l, vec3 rd_l) {
	if (abs(rd_l.z) < 1e-5) return -1.0;
	float t = -ro_l.z / rd_l.z;
	if (t < 0.0) return -1.0;
	return t;
}

void main() {
	vec2 res = u_resolution;
	vec2 fragUV = (gl_FragCoord.xy - 0.5 * res) / min(res.x, res.y);
	float t = u_time;

	// Camera with subtle pointer parallax.
	vec3 eye = vec3(0.0, 0.55, 4.0);
	if (u_inputActive > 0.5) {
		vec2 ptr = (u_input - 0.5) * 2.0;
		eye.xy += ptr * vec2(0.32, 0.18) * u_parallax;
	}
	vec3 target = vec3(0.0, 0.0, 0.0);
	vec3 fwd = normalize(target - eye);
	vec3 right = normalize(cross(fwd, vec3(0.0, 1.0, 0.0)));
	vec3 up = cross(right, fwd);
	vec3 ro = eye;
	vec3 rd = normalize(fwd + right * fragUV.x * 1.7 + up * fragUV.y * 1.7);

	vec3 crystalCentre = vec3(u_centerX * 1.6, 0.0, 0.0);
	mat3 R = rotY(t * u_rotY) * rotX(u_tiltX);
	mat3 Rinv = rotX(-u_tiltX) * rotY(-t * u_rotY);

	vec3 b = vec3(u_size);
	float rr = u_round;

	// Outer march toward crystal. Bounding sphere early-out.
	float boundR = u_size * 1.74 + u_round + 0.05;
	vec3 toC = crystalCentre - ro;
	float bb = dot(rd, toC);
	float cc = dot(toC, toC) - boundR * boundR;
	float disc = bb * bb - cc;
	bool hit = false;
	float tHit = 0.0;
	if (disc > 0.0) {
		float tNear = max(0.0, bb - sqrt(disc) - 0.05);
		float tt = tNear;
		for (int i = 0; i < 72; i++) {
			vec3 p = ro + rd * tt;
			vec3 pl = Rinv * (p - crystalCentre);
			float d = sdRoundBox(pl, b, rr);
			if (d < 0.0015) { hit = true; break; }
			if (tt > tNear + 8.0) break;
			tt += d * 0.92;
		}
		tHit = tt;
	}

	vec3 col;
	if (!hit) {
		col = sampleBG(ro, rd, t);
	} else {
		// Surface point + normal (tetrahedral in cube-local frame).
		vec3 p = ro + rd * tHit;
		vec3 pl = Rinv * (p - crystalCentre);
		const float e = 0.0015;
		vec2 k = vec2(1.0, -1.0);
		vec3 nLocal = normalize(
			k.xyy * sdRoundBox(pl + k.xyy * e, b, rr) +
			k.yyx * sdRoundBox(pl + k.yyx * e, b, rr) +
			k.yxy * sdRoundBox(pl + k.yxy * e, b, rr) +
			k.xxx * sdRoundBox(pl + k.xxx * e, b, rr)
		);
		vec3 N_world = normalize(R * nLocal);

		// Schlick Fresnel (F0 = 0.04 for dielectric glass).
		float cosI = clamp(dot(-rd, N_world), 0.0, 1.0);
		float F0 = 0.04;
		float fres = F0 + (1.0 - F0) * pow(1.0 - cosI, 5.0);

		// ── Per-channel refraction ────────────────────────────────────
		// eta_c = 1 / IOR_c. Dispersion spreads IOR by ±disp around u_ior.
		float iorR = u_ior - u_disp;
		float iorG = u_ior;
		float iorB = u_ior + u_disp;
		vec3 rR = refract(rd, N_world, 1.0 / iorR);
		vec3 rG = refract(rd, N_world, 1.0 / iorG);
		vec3 rB = refract(rd, N_world, 1.0 / iorB);

		vec3 channels[3];
		channels[0] = rR;
		channels[1] = rG;
		channels[2] = rB;
		vec3 results = vec3(0.0);
		for (int c = 0; c < 3; c++) {
			vec3 rdIn = channels[c];
			vec3 roIn = p + rdIn * 0.005;

			vec3 rdInL = Rinv * rdIn;
			vec3 roInL = Rinv * (roIn - crystalCentre);

			// Inner logo plane intersection (cube-local z=0).
			float tPlane = intersectLogoPlane(roInL, rdInL);

			// March to back face.
			float tInside = 0.0;
			bool exitFound = false;
			for (int i = 0; i < 50; i++) {
				vec3 plMarch = roInL + rdInL * tInside;
				float dIn = -sdRoundBox(plMarch, b, rr); // positive inside
				if (dIn < 0.0008) { exitFound = true; break; }
				tInside += dIn * 0.85 + 0.01;
				if (tInside > 6.0) break;
			}
			float tExit = exitFound ? tInside : 4.0;

			// Logo presence (if plane hit before exit AND within cube cross-section).
			float emitContrib = 0.0;
			if (tPlane > 0.0 && tPlane < tExit) {
				vec3 hitL = roInL + rdInL * tPlane;
				// Only render the logo where the plane is INSIDE the cube.
				// hitL.x and hitL.y must be within +- u_size (approximately).
				if (abs(hitL.x) < u_size * 0.98 && abs(hitL.y) < u_size * 0.98) {
					vec2 logoUV = (hitL.xy / u_size) * 0.5 + 0.5;
					// Cover-fit on the logo aspect.
					float logoAspect = u_logoSize.x / max(u_logoSize.y, 1.0);
					vec2 cu = logoUV;
					if (logoAspect > 1.0) cu.y = (logoUV.y - 0.5) * logoAspect + 0.5;
					else                   cu.x = (logoUV.x - 0.5) / max(logoAspect, 1e-3) + 0.5;
					vec4 ls = sampleLogoUV(cu);
					float pres = clamp(ls.a, 0.0, 1.0);
					emitContrib = pres;
				}
			}

			// Exit point + normal for second refraction.
			vec3 pExitL = roInL + rdInL * tExit;
			vec3 nExitL = normalize(
				k.xyy * sdRoundBox(pExitL + k.xyy * e, b, rr) +
				k.yyx * sdRoundBox(pExitL + k.yyx * e, b, rr) +
				k.yxy * sdRoundBox(pExitL + k.yxy * e, b, rr) +
				k.xxx * sdRoundBox(pExitL + k.xxx * e, b, rr)
			);
			float eta2 = (c == 0) ? iorR : (c == 1) ? iorG : iorB;
			// Refract going out (glass -> air): eta = IOR/1 inside, take negated normal.
			vec3 rdOut = refract(rdInL, -nExitL, eta2);
			if (length(rdOut) < 0.001) rdOut = reflect(rdInL, -nExitL);
			vec3 pExitW = crystalCentre + R * pExitL;
			vec3 rdOutW = normalize(R * rdOut);
			vec3 bgCol = sampleBG(pExitW, rdOutW, t);

			float emCol = (c == 0) ? u_emit.r : (c == 1) ? u_emit.g : u_emit.b;
			float bgChan = (c == 0) ? bgCol.r : (c == 1) ? bgCol.g : bgCol.b;

			// Beer-Lambert absorption.
			float absorbChan = (c == 0) ? u_absorb.r : (c == 1) ? u_absorb.g : u_absorb.b;
			float trans = exp(-(1.0 - absorbChan) * tExit * 0.45);

			float chanCol = mix(bgChan * trans, emCol * u_emitMul, emitContrib);

			if (c == 0) results.r = chanCol;
			if (c == 1) results.g = chanCol;
			if (c == 2) results.b = chanCol;
		}
		col = results;

		// Fresnel rim — blend toward reflected sky.
		vec3 refl = reflect(rd, N_world);
		vec3 envRefl = skyGradient(refl);
		col = mix(col, envRefl, fres * u_fres * 0.55);

		// Tight Blinn-Phong from a sun.
		vec3 V = -rd;
		vec3 sunDir = normalize(vec3(0.6, 0.7, 0.4));
		vec3 H = normalize(V + sunDir);
		float sp = pow(max(dot(N_world, H), 0.0), 110.0) * 1.6;
		col += vec3(1.0, 0.97, 0.92) * sp * u_spec;
	}

	// Vignette.
	float vr = length(fragUV);
	col *= 1.0 - smoothstep(0.55, 1.4, vr) * (0.55 * u_vignette);

	// Bloom approximation on bright pixels.
	float lum = dot(col, vec3(0.299, 0.587, 0.114));
	col += col * smoothstep(0.7, 1.4, lum) * u_bloom * 0.35;

	// Grain.
	float frameSeed = fract(t * 71.41);
	vec2 hp = fract((gl_FragCoord.xy + vec2(frameSeed * 7919.0, frameSeed * 1283.0)) * vec2(123.34, 456.21));
	hp += dot(hp, hp + 45.32);
	float g = fract(hp.x * hp.y);
	col += (g - 0.5) * 0.012;

	outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;
function compile(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        console.error('[crystal-logo-prism] compile failed:', gl.getShaderInfoLog(sh));
        gl.deleteShader(sh);
        throw new Error('compile');
    }
    return sh;
}
function parseHex(hex) {
    const h = (hex || '#ffffff').replace('#', '');
    const f = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    const n = parseInt(f, 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function buildLogoTexture(img) {
    const TARGET = 512;
    const iw = Math.max(1, img.naturalWidth);
    const ih = Math.max(1, img.naturalHeight);
    let W, H;
    if (iw >= ih) {
        W = TARGET;
        H = Math.max(8, Math.round(TARGET * ih / iw));
    }
    else {
        H = TARGET;
        W = Math.max(8, Math.round(TARGET * iw / ih));
    }
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(img, 0, 0, W, H);
    let data;
    try {
        data = ctx.getImageData(0, 0, W, H);
    }
    catch {
        return { canvas: cv, w: W, h: H };
    }
    const px = data.data;
    const cornerI = [0, (W - 1) * 4, (H - 1) * W * 4, ((H - 1) * W + (W - 1)) * 4];
    let bR = 0, bG = 0, bB = 0, bA = 0;
    for (const ci of cornerI) {
        bR += px[ci];
        bG += px[ci + 1];
        bB += px[ci + 2];
        bA += px[ci + 3];
    }
    bR /= 4;
    bG /= 4;
    bB /= 4;
    bA /= 4;
    const BG_TOL = 18;
    for (let i = 0; i < W * H; i++) {
        const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2], a = px[i * 4 + 3];
        const dr = r - bR, dg = g - bG, db = b - bB;
        if ((Math.abs(dr) + Math.abs(dg) + Math.abs(db) < BG_TOL && Math.abs(a - bA) < 24) || a < 16) {
            px[i * 4 + 3] = 0;
        }
        else {
            px[i * 4 + 3] = 255;
        }
    }
    ctx.putImageData(data, 0, 0);
    return { canvas: cv, w: W, h: H };
}
function CrystalLogoPrismHero(props) {
    const { size, input, reducedMotion, logo = 'https://crazygl.com/samples/crazygl.svg', logoEmission = '#9be5ff', logoBrightness = 1.4, bgTop = '#0d1430', bgBottom = '#04060f', vignette = 0.55, crystalSize = 1.05, crystalRound = 0.18, crystalCenterX = 0.32, rotSpeed = 0.25, tiltX = 0.2, ior = 1.5, dispersion = 0.055, fresnel = 1.1, specGloss = 1, absorbHex = '#dfe6ff', causticStrength = 0.9, causticHex = '#aecaff', bloom = 1, pointerParallax = 1, } = props;
    const content = useContent(props);
    const canvasRef = React.useRef(null);
    const glRef = React.useRef(null);
    const programRef = React.useRef(null);
    const uRef = React.useRef({});
    const logoTexRef = React.useRef(null);
    const logoSizeRef = React.useRef({ w: 512, h: 512 });
    const [assetsReady, setAssetsReady] = React.useState(false);
    useHeroReady(props, { until: assetsReady });
    React.useEffect(() => {
        const c = canvasRef.current;
        if (!c)
            return;
        const gl = c.getContext('webgl2', { antialias: false, alpha: false });
        if (!gl)
            return;
        glRef.current = gl;
        try {
            const p = gl.createProgram();
            gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VERT));
            gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, FRAG));
            gl.linkProgram(p);
            if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
                console.error('[crystal-logo-prism] link failed:', gl.getProgramInfoLog(p));
                throw new Error('link');
            }
            programRef.current = p;
            const buf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
            const loc = gl.getAttribLocation(p, 'a_position');
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
            for (const n of [
                'u_logo', 'u_resolution', 'u_logoSize', 'u_time', 'u_input', 'u_inputActive',
                'u_bgTop', 'u_bgBottom', 'u_vignette', 'u_emit', 'u_emitMul',
                'u_size', 'u_round', 'u_centerX', 'u_rotY', 'u_tiltX',
                'u_ior', 'u_disp', 'u_fres', 'u_spec', 'u_absorb',
                'u_caustic', 'u_causticCol', 'u_bloom', 'u_parallax',
            ]) {
                uRef.current[n] = gl.getUniformLocation(p, n);
            }
            gl.useProgram(p);
            gl.uniform1i(uRef.current.u_logo, 0);
            logoTexRef.current = gl.createTexture();
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, logoTexRef.current);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        }
        catch (e) {
            console.error('[crystal-logo-prism] init error:', e);
        }
    }, []);
    React.useEffect(() => {
        const gl = glRef.current;
        if (!gl)
            return;
        const tex = logoTexRef.current;
        if (!tex)
            return;
        // White placeholder so the texture is initialized.
        {
            const cv = document.createElement('canvas');
            cv.width = 16;
            cv.height = 16;
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cv);
            logoSizeRef.current = { w: 16, h: 16 };
        }
        if (!logo) {
            setAssetsReady(true);
            return;
        }
        const img = new Image();
        img.crossOrigin = 'anonymous';
        let cancelled = false;
        img.onload = () => {
            if (cancelled || !glRef.current) {
                setAssetsReady(true);
                return;
            }
            try {
                const { canvas, w, h } = buildLogoTexture(img);
                gl.activeTexture(gl.TEXTURE0);
                gl.bindTexture(gl.TEXTURE_2D, tex);
                gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
                gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
                logoSizeRef.current = { w, h };
            }
            catch (e) {
                console.error('[crystal-logo-prism] logo build failed', e);
            }
            setAssetsReady(true);
        };
        img.onerror = () => { /* keep placeholder */ setAssetsReady(true); };
        img.src = logo;
        return () => { cancelled = true; };
    }, [logo]);
    React.useEffect(() => {
        const c = canvasRef.current, gl = glRef.current;
        if (!c || !gl)
            return;
        // Ray-marched + per-channel CA = expensive. Render at 0.7x DPR.
        const dpr = Math.min(size.dpr, 1.5) * 0.7;
        const w = Math.max(1, Math.floor(size.width * dpr));
        const h = Math.max(1, Math.floor(size.height * dpr));
        if (c.width !== w)
            c.width = w;
        if (c.height !== h)
            c.height = h;
        gl.viewport(0, 0, w, h);
    }, [size.width, size.height, size.dpr]);
    const eff = reducedMotion ? 0 : rotSpeed;
    useHeroAnimationFrame(props.rootRef, ({ elapsed }) => {
        const gl = glRef.current, p = programRef.current, c = canvasRef.current, tex = logoTexRef.current;
        if (!gl || !p || !c || !tex)
            return;
        gl.useProgram(p);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        const u = uRef.current;
        const [tR, tG, tB] = parseHex(bgTop);
        const [bR, bG, bB] = parseHex(bgBottom);
        const [eR, eG, eB] = parseHex(logoEmission);
        const [aR, aG, aB] = parseHex(absorbHex);
        const [cR, cG, cB] = parseHex(causticHex);
        gl.uniform2f(u.u_resolution, c.width, c.height);
        gl.uniform2f(u.u_logoSize, logoSizeRef.current.w, logoSizeRef.current.h);
        gl.uniform1f(u.u_time, reducedMotion ? 0 : elapsed);
        gl.uniform2f(u.u_input, input.x, 1 - input.y);
        gl.uniform1f(u.u_inputActive, input.active ? 1 : 0);
        gl.uniform3f(u.u_bgTop, tR, tG, tB);
        gl.uniform3f(u.u_bgBottom, bR, bG, bB);
        gl.uniform1f(u.u_vignette, vignette);
        gl.uniform3f(u.u_emit, eR, eG, eB);
        gl.uniform1f(u.u_emitMul, logoBrightness);
        gl.uniform1f(u.u_size, crystalSize);
        gl.uniform1f(u.u_round, crystalRound);
        gl.uniform1f(u.u_centerX, crystalCenterX);
        gl.uniform1f(u.u_rotY, eff);
        gl.uniform1f(u.u_tiltX, tiltX);
        gl.uniform1f(u.u_ior, ior);
        gl.uniform1f(u.u_disp, dispersion);
        gl.uniform1f(u.u_fres, fresnel);
        gl.uniform1f(u.u_spec, specGloss);
        gl.uniform3f(u.u_absorb, aR, aG, aB);
        gl.uniform1f(u.u_caustic, causticStrength);
        gl.uniform3f(u.u_causticCol, cR, cG, cB);
        gl.uniform1f(u.u_bloom, bloom);
        gl.uniform1f(u.u_parallax, pointerParallax);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    });
    const contentSide = crystalCenterX >= 0 ? 'left' : 'right';
    return (_jsxs(_Fragment, { children: [_jsx("crazygl-stage", { style: { position: 'absolute', inset: 0, zIndex: 0, overflow: 'hidden', background: bgBottom }, children: _jsx("canvas", { ref: canvasRef, className: "crazygl-crystal-prism-canvas", "aria-hidden": "true" }) }), _jsx("crazygl-content", { style: {
                    position: 'absolute',
                    inset: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: contentSide === 'left' ? 'flex-start' : 'flex-end',
                    padding: 'clamp(1.5rem, 5vw, 4rem)',
                    zIndex: 1,
                    maxWidth: '100%',
                }, children: _jsx("div", { style: { maxWidth: 'min(48ch, 50%)' }, children: content.node }) })] }));
}
export default function CrystalLogoPrism(props) {
    return _jsx(CrazyGLWrapper, { hero: CrystalLogoPrismHero, metadata: metadata, ...props });
}
export { metadata };
