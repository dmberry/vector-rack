// Vector Rack: the rack's audio DSP in C11, ported from rack-worklet.js.
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Each function follows the JavaScript class or method of the same name, with the same order of
// floating-point operations, so that the output matches the worklet sample for sample. Where an
// expression in JS calls a function with side effects (Wander.at), the calls are made in separate
// statements here, because C leaves the order of evaluation of operands unspecified.

#pragma clang fp contract(off)
#ifdef __GNUC__
#pragma GCC diagnostic ignored "-Wunknown-pragmas"
#endif
#pragma STDC FP_CONTRACT OFF

#include "rack.h"

#include <math.h>

// The transcendental functions. By default the platform's libm, as JavaScriptCore (Safari) uses for
// Math.*. With -DRACK_V8_MATH, fdlibm as V8 (Node, Chrome) has it, for the parity test against
// references rendered in Node: see jsmath.c.
#ifdef RACK_V8_MATH
#include "jsmath.h"
#define m_sin js_sin
#define m_cos js_cos
#define m_exp js_exp
#define m_log js_log
#define m_pow js_pow
#else
#define m_sin sin
#define m_cos cos
#define m_exp exp
#define m_log log
#define m_pow pow
#endif
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

#define N RACK_BLOCK
#define SR0 48000.0
#define PI 3.141592653589793      // Math.PI

static inline double flush(double v) { return (v + 1e-18) - 1e-18; }   // values under about 1e-34 become 0

// Math.round: the nearest integer, halves toward +infinity. x - floor(x) is exact.
static inline double jround(double x) { double r = floor(x); return (x - r >= 0.5) ? r + 1.0 : r; }
// Math.min and Math.max: NaN if either is NaN (as the worklet's meters show once a NaN gets in),
// and min(0, -0) = -0, max(0, -0) = 0
static inline double jmin(double a, double b) {
    if (a != a || b != b) return NAN;
    if (a == b) return signbit(a) ? a : b;
    return a < b ? a : b;
}
static inline double jmax(double a, double b) {
    if (a != a || b != b) return NAN;
    if (a == b) return signbit(a) ? b : a;
    return a > b ? a : b;
}

// ---- Ring ----

typedef struct { double *b; int32_t m; int32_t w; } Ring;

static int ring_size(double size) { int n = 2; while (n < size) n <<= 1; return n; }

typedef struct { double *base; size_t used, cap; } Arena;

static double *arena_take(Arena *a, size_t n) {   // carved at slot creation, never on failure in practice: sizes are computed at rack_create
    if (a->used + n > a->cap) return NULL;
    double *p = a->base + a->used;
    a->used += n;
    return p;
}

static void ring_init(Ring *r, Arena *a, double size) {
    int n = ring_size(size);
    r->b = arena_take(a, (size_t)n);
    r->m = n - 1;
    r->w = 0;
    memset(r->b, 0, sizeof(double) * (size_t)n);
}
static inline double ring_past(const Ring *r, int32_t d) { return r->b[(r->w - d) & r->m]; }
static inline double ring_cubic(const Ring *r, double d) {   // four-point Catmull-Rom
    const double pos = r->w - d, fi = floor(pos), f = pos - fi;
    const int32_t i0 = (int32_t)fi, m = r->m;
    const double *b = r->b;
    const double xm1 = b[(i0 - 1) & m], x0 = b[i0 & m], x1 = b[(i0 + 1) & m], x2 = b[(i0 + 2) & m];
    const double c1 = 0.5 * (x1 - xm1), c2 = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2, c3 = 0.5 * (x2 - xm1) + 1.5 * (x0 - x1);
    return x0 + f * (c1 + f * (c2 + f * c3));
}
static inline double ring_frac(const Ring *r, double d) {    // linear (Low CPU)
    const double pos = r->w - d, fi = floor(pos), f = pos - fi;
    const int32_t i0 = (int32_t)fi;
    const double a = r->b[i0 & r->m];
    return a + (r->b[(i0 + 1) & r->m] - a) * f;
}
static inline void ring_write(Ring *r, double v) { r->b[r->w] = v; r->w = (r->w + 1) & r->m; }
static void ring_clear(Ring *r) { memset(r->b, 0, sizeof(double) * (size_t)(r->m + 1)); }

static double onepole(double hz, double fs) { return 1 - m_exp(-2 * PI * jmin(hz, fs / 2 - 1) / fs); }
static double dampHz(double d) { return 20000 * m_pow(1.5 / 20, d); }
static double shelf(double hf, double len, double decay, double fs) { return m_pow(10, -3 * len * (1 / hf - 1) / (decay * fs)); }

// splitmix64's finaliser: a uniform value in [-1, 1) for a uint64 key (hrand)
static double hrand(uint64_t key) {
    uint64_t z = key * 0x9E3779B97F4A7C15ULL;
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
    z ^= z >> 31;
    return (double)(z >> 11) * 0x1p-52 - 1;
}

typedef struct { double seg; uint64_t key; double k, r0, r1; } Wander;

static void wander_init(Wander *w, double seg, int row) { w->seg = seg; w->key = (uint64_t)row << 40; w->k = -2; w->r0 = 0; w->r1 = 0; }
static double wander_at(Wander *w, double t) {
    const double k = floor(t / w->seg);
    if (k != w->k) {
        w->r0 = (k == w->k + 1) ? w->r1 : hrand(w->key + (uint64_t)(int64_t)k);
        w->r1 = hrand(w->key + (uint64_t)(int64_t)(k + 1));
        w->k = k;
    }
    const double f = (t - k * w->seg) / w->seg;
    return w->r0 + (w->r1 - w->r0) * (0.5 - 0.5 * m_cos(PI * f));
}

// the 1970s band limit: elliptic, order 7 (BB, BA)
static const double BB[8] = {0.010797616413563258, 0.032582076230313485, 0.0652861055511096, 0.08848436957497463, 0.08848436957497463, 0.06528610555110961, 0.032582076230313485, 0.010797616413563256};
static const double BA[8] = {1.0, -2.5101985375387024, 4.362113751471106, -4.8369002756017245, 3.9162477405270897, -2.18695549749388, 0.8019533579933469, -0.15196020381731343};
typedef struct { double z[7]; } Band;
static inline double band_tick(Band *bd, double x) {
    double *z = bd->z;
    const double y = BB[0] * x + z[0];
    for (int i = 0; i < 6; i++) z[i] = BB[i + 1] * x - BA[i + 1] * y + z[i + 1];
    z[6] = BB[7] * x - BA[7] * y;
    return flush(y);
}

// colour: tank rate divisor, HF T60 fraction of Decay (0: no shelf), shelf crossover Hz, wander share, flutter share
static const double COLOURS[3][5] = {{1, 0, 0, 0, 0}, {1, 0.55, 4500, 0.4, 0.04}, {2, 0.7, 3500, 0.5, 0.07}};
#define FLUTTER_HZ 31.0

// MOTION: params that glide (lin), glide in ratios (log), or fade the wet out and back (jump). -1 ends a list.
static const int MO_LIN[4][4] = {{1, 3, -1, -1}, {3, 4, 5, -1}, {1, 3, 4, -1}, {1, 2, 3, -1}};
static const int MO_LOG[4][2] = {{0, -1}, {0, -1}, {0, -1}, {-1, -1}};
static const int MO_JUMP[4][4] = {{2, -1, -1, -1}, {1, 2, 6, -1}, {2, 5, -1, -1}, {0, 4, -1, -1}};
static const int NPARAMS[4] = {4, 7, 6, 5};
static const double DEFAULTS[4][7] = {{4, 0.5, 20, 1}, {2.5, 1, 10, 0.3, 0.5, 1, 0}, {3, 0.5, 20, 0.5, 1, 0}, {375, 0.4, 0.4, 1, 1}};

static const int REV_LENS[8] = {1693, 1931, 2203, 2477, 2789, 3109, 3457, 3833};
static const int REV_DIFF[4] = {347, 467, 593, 751};
static const int HALL_LENS[8] = {2129, 2417, 2767, 3109, 3491, 3889, 4327, 4793};
static const double HALL_RATES[8] = {0.89, 1.37, 3.97, 1.06, 2.71, 1.73, 3.13, 2.29};
static const double HALL_DEPTH[8] = {1.7, 1.2, 0.6, 1.5, 0.8, 1.3, 0.7, 1.0};

#define PLATE_R (SR0 / 29761)
static const int PLATE_IN_L[4] = {142, 107, 379, 277};
static const double PLATE_IN_G[4] = {0.75, 0.75, 0.625, 0.625};
static const int PLATE_AP1[2] = {672, 908}, PLATE_D1[2] = {4453, 4217}, PLATE_AP2[2] = {1800, 2656}, PLATE_D2[2] = {3720, 3163};
// output taps: half, element (0 d1, 1 ap2, 2 d2), paper offset, sign
static const int PLATE_TL[7][4] = {{1, 0, 266, 1}, {1, 0, 2974, 1}, {1, 1, 1913, -1}, {1, 2, 1996, 1}, {0, 0, 1990, -1}, {0, 1, 187, -1}, {0, 2, 1066, -1}};
static const int PLATE_TR[7][4] = {{0, 0, 353, 1}, {0, 0, 3627, 1}, {0, 1, 1228, -1}, {0, 2, 2673, 1}, {1, 0, 2111, -1}, {1, 1, 335, -1}, {1, 2, 121, -1}};
#define PLATE_EXC 26.0
#define PLATE_RATE 1.0
static const double PLATE_WANDER_HZ[2] = {1.3, 1.7};
#define PLATE_WET 0.6

// ---- FX: one struct carries the fields of every kind; a slot uses those of its kind ----

typedef struct {
    int kind;
    double sr;
    const int *lowcpu;
    int has_p, has_t;
    double p[RACK_MAX_PARAMS], t[RACK_MAX_PARAMS];
    double n;                           // samples processed (an integer)
    double wL[N], wR[N], d;
    // reverb and hall
    int L[8], Dl[4];
    Ring lines[8], dx[4], dy[4], pre;
    double z[8], o[8], g[8], a;
    int pd;
    // hall
    double zs[8];
    int down;
    Band dn, uL, uR;
    double wet[2];
    int base[8];
    double depth[8];
    Wander sw[8], fw[8];
    const double *c;
    double cx, sh[8];
    // plate
    Ring ins[4], ap1[2], d1[2], ap2[2], d2[2];
    double zb, zd[2], pzs[2], psh[2];
    int key_valid, key_ci;
    double key_size;
    double cross[2];
    int ind[4];
    double gin[4];
    int Lap1[2], Ld1[2], Lap2[2], Ld2[2];
    int taps[2][7][4];
    Wander segs[4];
    double gain, g2, bw;
    // delay
    Ring lL, lR;
    double zL, zR;
    int dl;
} FX;

static void fx_changed(FX *f);
static void fx_clear(FX *f);

// sizes of each kind's rings, in doubles, for the arena
static size_t kind_doubles(int kind, double sr) {
    size_t s = 0;
    if (kind == RACK_REVERB || kind == RACK_HALL) {
        s += 8 * (size_t)ring_size(8192) + 8 * (size_t)ring_size(1024) + (size_t)ring_size(ceil(0.25 * sr) + N);
    } else if (kind == RACK_PLATE) {
        const double R = PLATE_R * sr / SR0;
        s += (size_t)ring_size(ceil(0.2 * sr) + N);
        for (int i = 0; i < 4; i++) s += (size_t)ring_size(jround(PLATE_IN_L[i] * R) + 8);
        for (int h = 0; h < 2; h++) {
            const int ls[4] = {PLATE_AP1[h], PLATE_D1[h], PLATE_AP2[h], PLATE_D2[h]};
            for (int e = 0; e < 4; e++) s += (size_t)ring_size(ceil(ls[e] * R * 2 + PLATE_EXC * sr / SR0) + 8);
        }
    } else {
        s += 2 * (size_t)ring_size(ceil(2 * sr) + N);
    }
    return s;
}

static void hall_tables(FX *f, int down) {
    const double fs = f->sr / down, s = f->sr / SR0;
    f->down = down;
    for (int j = 0; j < 8; j++) {
        if (down == 1) f->base[j] = (int)jround(HALL_LENS[j] * s);
        else {
            const double x = HALL_LENS[j] * s / down;   // half to even, as numpy
            f->base[j] = (int)(fabs(fmod(x, 1)) == 0.5 ? 2 * jround(x / 2) : jround(x));
        }
        f->depth[j] = HALL_DEPTH[j] / 1000 * f->sr / down;
        wander_init(&f->sw[j], jround(fs / HALL_RATES[j]), j);
        wander_init(&f->fw[j], jround(fs / (FLUTTER_HZ * (1 + 0.11 * j))), j + 8);
    }
}

// the constructors: rings carved from the slot's arena, already zeroed
static void fx_init(FX *f, int kind, double sr, Arena *ar, const int *lowcpu) {
    memset(f, 0, sizeof *f);
    f->kind = kind; f->sr = sr; f->lowcpu = lowcpu; f->d = 1;
    const double s = sr / SR0;
    if (kind == RACK_REVERB || kind == RACK_HALL) {
        for (int j = 0; j < 8; j++) f->L[j] = (int)jround(REV_LENS[j] * s);
        for (int i = 0; i < 4; i++) f->Dl[i] = (int)jround(REV_DIFF[i] * s);
        for (int j = 0; j < 8; j++) ring_init(&f->lines[j], ar, 8192);
        for (int i = 0; i < 4; i++) ring_init(&f->dx[i], ar, 1024);
        for (int i = 0; i < 4; i++) ring_init(&f->dy[i], ar, 1024);
        ring_init(&f->pre, ar, ceil(0.25 * sr) + N);
        if (kind == RACK_HALL) { f->down = 1; hall_tables(f, 1); }
    } else if (kind == RACK_PLATE) {
        const double R = PLATE_R * sr / SR0;
        ring_init(&f->pre, ar, ceil(0.2 * sr) + N);
        for (int i = 0; i < 4; i++) ring_init(&f->ins[i], ar, jround(PLATE_IN_L[i] * R) + 8);
#define ROOM(l) (ceil((l) * R * 2 + PLATE_EXC * sr / SR0) + 8)
        for (int h = 0; h < 2; h++) ring_init(&f->ap1[h], ar, ROOM(PLATE_AP1[h]));
        for (int h = 0; h < 2; h++) ring_init(&f->d1[h], ar, ROOM(PLATE_D1[h]));
        for (int h = 0; h < 2; h++) ring_init(&f->ap2[h], ar, ROOM(PLATE_AP2[h]));
        for (int h = 0; h < 2; h++) ring_init(&f->d2[h], ar, ROOM(PLATE_D2[h]));
#undef ROOM
        f->down = 1;
    } else {
        ring_init(&f->lL, ar, ceil(2 * sr) + N);
        ring_init(&f->lR, ar, ceil(2 * sr) + N);
    }
}

static void fx_clear(FX *f) {
    if (f->kind == RACK_REVERB || f->kind == RACK_HALL) {
        for (int j = 0; j < 8; j++) ring_clear(&f->lines[j]);
        for (int i = 0; i < 4; i++) { ring_clear(&f->dx[i]); ring_clear(&f->dy[i]); }
        ring_clear(&f->pre);
        memset(f->z, 0, sizeof f->z);
        if (f->kind == RACK_HALL) {
            memset(f->zs, 0, sizeof f->zs);
            memset(&f->dn, 0, sizeof f->dn); memset(&f->uL, 0, sizeof f->uL); memset(&f->uR, 0, sizeof f->uR);
        }
    } else if (f->kind == RACK_PLATE) {
        ring_clear(&f->pre);
        for (int i = 0; i < 4; i++) ring_clear(&f->ins[i]);
        for (int h = 0; h < 2; h++) { ring_clear(&f->ap1[h]); ring_clear(&f->d1[h]); ring_clear(&f->ap2[h]); ring_clear(&f->d2[h]); }
        f->zb = 0; f->zd[0] = f->zd[1] = 0; f->pzs[0] = f->pzs[1] = 0;
        memset(&f->dn, 0, sizeof f->dn); memset(&f->uL, 0, sizeof f->uL); memset(&f->uR, 0, sizeof f->uR);
    } else {
        ring_clear(&f->lL); ring_clear(&f->lR); f->zL = 0; f->zR = 0;
    }
}

static void fx_setNow(FX *f, const double *p) {
    memcpy(f->p, p, sizeof f->p);
    f->has_p = 1; f->has_t = 0;
    fx_changed(f);
}

static int is_soft(int kind, int k) {
    for (int i = 0; i < 4 && MO_LIN[kind][i] >= 0; i++) if (MO_LIN[kind][i] == k) return 1;
    for (int i = 0; i < 2 && MO_LOG[kind][i] >= 0; i++) if (MO_LOG[kind][i] == k) return 1;
    return 0;
}

static void fx_setTarget(FX *f, const double *p) {
    if (!f->has_p) { fx_setNow(f, p); return; }
    for (int k = 0; k < NPARAMS[f->kind]; k++) if (!is_soft(f->kind, k)) f->p[k] = p[k];
    memcpy(f->t, p, sizeof f->t);
    f->has_t = 1;
    fx_changed(f);
}

static void fx_glide(FX *f) {                    // one block's step toward the target (30 ms one-pole)
    if (!f->has_t) return;
    const double a = 1 - m_exp(-N / (0.03 * f->sr));
    int done = 1;
    for (int i = 0; i < 4 && MO_LIN[f->kind][i] >= 0; i++) {
        const int k = MO_LIN[f->kind][i];
        const double c = f->p[k], t = f->t[k];
        if (c == t) continue;
        double v = c + (t - c) * a;
        if (fabs(t - v) < 1e-4 * jmax(1, fabs(t))) v = t; else done = 0;
        f->p[k] = v;
    }
    for (int i = 0; i < 2 && MO_LOG[f->kind][i] >= 0; i++) {
        const int k = MO_LOG[f->kind][i];
        const double c = f->p[k], t = f->t[k];
        if (c == t) continue;
        double v = m_exp(m_log(c) + (m_log(t) - m_log(c)) * a);
        if (fabs(t - v) < 1e-4 * jmax(1, fabs(t))) v = t; else done = 0;
        f->p[k] = v;
    }
    fx_changed(f);
    if (done) f->has_t = 0;
}

// ---- Reverb ----

static void reverb_changed(FX *f) {
    const double *p = f->p;
    f->pd = (int)floor(p[RACK_REVERB_PREDELAY] / 1000 * f->sr);
    for (int j = 0; j < 8; j++) f->g[j] = m_pow(10, -3 * f->L[j] / (f->sr * p[RACK_REVERB_SIZE]));
    f->a = onepole(dampHz(p[RACK_REVERB_DAMP]), f->sr);
}

static inline double reverb_front(FX *f, double m) {   // the pre-delay and the four allpass diffusers
    ring_write(&f->pre, m);
    double v = ring_past(&f->pre, f->pd + 1);
    for (int i = 0; i < 4; i++) {
        const int dl = f->Dl[i];
        const double xp = ring_past(&f->dx[i], dl), yp = ring_past(&f->dy[i], dl);
        const double y = -0.6 * v + xp + 0.6 * yp;
        ring_write(&f->dx[i], v); ring_write(&f->dy[i], flush(y));
        v = y;
    }
    return v;
}

static void reverb_process(FX *f, const double *xL, const double *xR, int n) {
    const double mix = f->p[RACK_REVERB_MIX], a = f->a;
    double *o = f->o, *z = f->z;
    for (int i = 0; i < n; i++) {
        const double inj = reverb_front(f, (xL[i] + xR[i]) * 0.5) * 0.35;
        double sum = 0;
        for (int j = 0; j < 8; j++) { o[j] = ring_past(&f->lines[j], f->L[j]); sum += o[j]; }
        const double h = 0.25 * sum;
        for (int j = 0; j < 8; j++) {
            z[j] = a * ((o[j] - h + inj) * f->g[j]) + (1 - a) * z[j];
            ring_write(&f->lines[j], flush(z[j]));
        }
        f->wL[i] = (o[0] + o[2] + o[4] + o[6]) * 0.5 * mix * 1.4;
        f->wR[i] = -(o[1] + o[3] + o[5] + o[7]) * 0.5 * mix * 1.4;
    }
    f->d = 1 - mix;
    f->n += n;
}

// ---- Hall ----

static void hall_changed(FX *f) {
    const double *p = f->p;
    const double *c = COLOURS[(int)jmax(0, jmin(2, jround(p[RACK_HALL_COLOUR])))];
    if ((int)c[0] != f->down) { fx_clear(f); hall_tables(f, (int)c[0]); }
    f->c = c;
    const double fs = f->sr / c[0];
    f->pd = (int)floor(p[RACK_HALL_PREDELAY] / 1000 * f->sr);
    for (int j = 0; j < 8; j++) f->g[j] = m_pow(10, -3 * f->base[j] / (fs * p[RACK_HALL_SIZE]));
    f->a = onepole(dampHz(p[RACK_HALL_DAMP]), fs);
    if (c[1] != 0) {
        f->cx = onepole(c[2], fs);
        for (int j = 0; j < 8; j++) f->sh[j] = shelf(c[1], f->base[j], p[RACK_HALL_SIZE], fs);
    }
}

static inline void hall_tank(FX *f, double inj, double t) {
    const double *c = f->c, mod = f->p[RACK_HALL_MOD], a = f->a;
    double *o = f->o, *z = f->z, *zs = f->zs;
    const int lowcpu = *f->lowcpu;
    double sum = 0;
    for (int j = 0; j < 8; j++) {
        double sw = wander_at(&f->sw[j], t) * f->depth[j];
        if (c[4] != 0) { const double fw = wander_at(&f->fw[j], t); sw += c[4] * fw * f->depth[j]; }
        o[j] = lowcpu ? ring_frac(&f->lines[j], f->base[j] + mod * sw) : ring_cubic(&f->lines[j], f->base[j] + mod * sw);
        sum += o[j];
    }
    const double h = 0.25 * sum;
    for (int j = 0; j < 8; j++) {
        z[j] = a * ((o[j] - h + inj) * f->g[j]) + (1 - a) * z[j];
        double y = z[j];
        if (c[1] != 0) { zs[j] = f->cx * y + (1 - f->cx) * zs[j]; y = zs[j] + f->sh[j] * (y - zs[j]); }
        ring_write(&f->lines[j], flush(y));
    }
    f->wet[0] = (o[0] + o[2] + o[4] + o[6]) * 0.5;
    f->wet[1] = -(o[1] + o[3] + o[5] + o[7]) * 0.5;
}

static void hall_process(FX *f, const double *xL, const double *xR, int n) {
    const double mix = f->p[RACK_HALL_MIX], k = mix * 1.4;
    for (int i = 0; i < n; i++) {
        const double t = f->n + i;
        const double inj = reverb_front(f, (xL[i] + xR[i]) * 0.5) * 0.35;
        if (f->down == 1) {
            hall_tank(f, inj, t);
            f->wL[i] = f->wet[0] * k; f->wR[i] = f->wet[1] * k;
        } else {
            const double v = band_tick(&f->dn, inj);
            double uL = 0, uR = 0;
            const int64_t ti = (int64_t)t;
            if ((ti & 1) == 0) { hall_tank(f, v, (double)(ti >> 1)); uL = 2 * f->wet[0]; uR = 2 * f->wet[1]; }
            f->wL[i] = band_tick(&f->uL, uL) * k; f->wR[i] = band_tick(&f->uR, uR) * k;
        }
    }
    f->d = 1 - mix;
    f->n += n;
}

// ---- Plate ----

static inline Ring *plate_line(FX *f, int h, int e) { return e == 0 ? &f->d1[h] : e == 1 ? &f->ap2[h] : &f->d2[h]; }

static void plate_changed(FX *f) {
    const double *p = f->p;
    const int ci = (int)jmax(0, jmin(2, jround(p[RACK_PLATE_COLOUR])));
    const double *c = COLOURS[ci];
    if ((int)c[0] != f->down) { fx_clear(f); f->down = (int)c[0]; }
    f->c = c;
    const double down = c[0], fs = f->sr / down, R = PLATE_R * f->sr / SR0;
    const double size = p[RACK_PLATE_SIZE];
    if (!f->key_valid || size != f->key_size || ci != f->key_ci) {   // lengths and taps: on a size or colour change
        const double sc = R * size / down;
        for (int i = 0; i < 4; i++) { f->ind[i] = (int)jround(PLATE_IN_L[i] * R / down); f->gin[i] = PLATE_IN_G[i]; }
        for (int h = 0; h < 2; h++) {
            f->Lap1[h] = (int)jround(PLATE_AP1[h] * sc); f->Ld1[h] = (int)jround(PLATE_D1[h] * sc);
            f->Lap2[h] = (int)jround(PLATE_AP2[h] * sc); f->Ld2[h] = (int)jround(PLATE_D2[h] * sc);
        }
        for (int i = 0; i < 7; i++) {
            f->taps[0][i][0] = PLATE_TL[i][0]; f->taps[0][i][1] = PLATE_TL[i][1]; f->taps[0][i][2] = (int)jround(PLATE_TL[i][2] * sc); f->taps[0][i][3] = PLATE_TL[i][3];
            f->taps[1][i][0] = PLATE_TR[i][0]; f->taps[1][i][1] = PLATE_TR[i][1]; f->taps[1][i][2] = (int)jround(PLATE_TR[i][2] * sc); f->taps[1][i][3] = PLATE_TR[i][3];
        }
        wander_init(&f->segs[0], jround(fs / PLATE_WANDER_HZ[0]), 2);
        wander_init(&f->segs[1], jround(fs / PLATE_WANDER_HZ[1]), 3);
        wander_init(&f->segs[2], jround(fs / FLUTTER_HZ), 4);
        wander_init(&f->segs[3], jround(fs / (FLUTTER_HZ * 1.23)), 5);
        f->key_valid = 1; f->key_size = size; f->key_ci = ci;
    }
    double total = 0;
    total = total + f->Lap1[0] + f->Lap1[1]; total = total + f->Ld1[0] + f->Ld1[1];
    total = total + f->Lap2[0] + f->Lap2[1]; total = total + f->Ld2[0] + f->Ld2[1];
    f->gain = m_pow(10, -3 * (total / 4) / (p[RACK_PLATE_DECAY] * fs));
    f->g2 = jmin(0.5, jmax(0.25, f->gain + 0.15));
    f->pd = (int)floor(p[RACK_PLATE_PREDELAY] / 1000 * f->sr);
    f->bw = onepole(dampHz(0.5 * p[RACK_PLATE_DAMP]), f->sr);
    f->a = onepole(dampHz(p[RACK_PLATE_DAMP]), fs);
    if (c[1] != 0) {
        f->cx = onepole(c[2], fs);
        for (int h = 0; h < 2; h++) f->psh[h] = shelf(c[1], f->Lap1[h] + f->Ld1[h] + f->Lap2[h] + f->Ld2[h], p[RACK_PLATE_DECAY], fs);
    }
}

static inline void plate_tank(FX *f, double v, double t) {
    const double *c = f->c, fs = f->sr / f->down;
    for (int i = 0; i < 4; i++) {                // input diffusion
        Ring *r = &f->ins[i];
        const double g = f->gin[i], sd = ring_past(r, f->ind[i]), s = flush(v - g * sd);
        ring_write(r, s); v = g * s + sd;
    }
    double wl = 0, wr = 0;                       // output taps, read before this sample's writes
    for (int i = 0; i < 7; i++) { const int *tp = f->taps[0][i]; wl += tp[3] * ring_past(plate_line(f, tp[0], tp[1]), tp[2]); }
    for (int i = 0; i < 7; i++) { const int *tp = f->taps[1][i]; wr += tp[3] * ring_past(plate_line(f, tp[0], tp[1]), tp[2]); }
    const double gain = f->gain, g1 = 0.7, g2 = f->g2, a = f->a;
    double *cross = f->cross;
    cross[0] = ring_past(&f->d2[1], f->Ld2[1]) * gain; cross[1] = ring_past(&f->d2[0], f->Ld2[0]) * gain;
    const double ph = 2 * PI * PLATE_RATE * t / fs, exc = f->p[RACK_PLATE_MOD] * PLATE_EXC * (f->sr / SR0) / f->down;
    const int lowcpu = *f->lowcpu;
    for (int h = 0; h < 2; h++) {
        double lfo = h == 0 ? m_sin(ph) : m_cos(ph);
        if (c[3] != 0 || c[4] != 0) {
            const double w1 = wander_at(&f->segs[h], t);
            const double w2 = wander_at(&f->segs[2 + h], t);
            lfo = (1 - c[3]) * lfo + c[3] * w1 + c[4] * w2;
        }
        double u = flush(v + cross[h]);
        double sd = lowcpu ? ring_frac(&f->ap1[h], f->Lap1[h] + exc * lfo) : ring_cubic(&f->ap1[h], f->Lap1[h] + exc * lfo);
        double s = flush(u + g1 * sd);           // decay diffusion 1, with the paper's sign
        ring_write(&f->ap1[h], s);
        u = sd - g1 * s;
        double y = ring_past(&f->d1[h], f->Ld1[h]);
        ring_write(&f->d1[h], flush(u));
        f->zd[h] = a * y + (1 - a) * f->zd[h]; y = f->zd[h];
        if (c[1] != 0) { f->pzs[h] = f->cx * y + (1 - f->cx) * f->pzs[h]; y = f->pzs[h] + f->psh[h] * (y - f->pzs[h]); }
        y *= gain;
        sd = ring_past(&f->ap2[h], f->Lap2[h]);
        s = flush(y - g2 * sd);
        ring_write(&f->ap2[h], s);
        ring_write(&f->d2[h], g2 * s + sd);
    }
    f->wet[0] = wl * PLATE_WET; f->wet[1] = wr * PLATE_WET;
}

static void plate_process(FX *f, const double *xL, const double *xR, int n) {
    const double mix = f->p[RACK_PLATE_MIX];
    for (int i = 0; i < n; i++) {
        const double t = f->n + i;
        ring_write(&f->pre, (xL[i] + xR[i]) * 0.5);
        double v = ring_past(&f->pre, f->pd + 1);
        f->zb = f->bw * v + (1 - f->bw) * f->zb; v = f->zb;
        if (f->down == 1) {
            plate_tank(f, v, t);
            f->wL[i] = f->wet[0] * mix; f->wR[i] = f->wet[1] * mix;
        } else {
            const double vd = band_tick(&f->dn, v);
            double uL = 0, uR = 0;
            const int64_t ti = (int64_t)t;
            if ((ti & 1) == 0) { plate_tank(f, vd, (double)(ti >> 1)); uL = 2 * f->wet[0]; uR = 2 * f->wet[1]; }
            f->wL[i] = band_tick(&f->uL, uL) * mix; f->wR[i] = band_tick(&f->uR, uR) * mix;
        }
    }
    f->d = 1 - mix;
    f->n += n;
}

// ---- Delay ----

static void delay_changed(FX *f) {
    f->dl = (int)jmax(1, floor(f->p[RACK_DELAY_TIME] / 1000 * f->sr));
    f->a = onepole(dampHz(f->p[RACK_DELAY_DAMP]), f->sr);
}

static void delay_process(FX *f, const double *xL, const double *xR, int n) {
    const int dl = f->dl;
    const double a = f->a, fb = f->p[RACK_DELAY_FEEDBACK], m = f->p[RACK_DELAY_MIX];
    const int pp = f->p[RACK_DELAY_PINGPONG] >= 0.5;
    for (int i = 0; i < n; i++) {
        const double pL = ring_past(&f->lL, dl), pR = ring_past(&f->lR, dl);
        f->zL = a * (pL * fb) + (1 - a) * f->zL;
        f->zR = a * (pR * fb) + (1 - a) * f->zR;
        if (pp) { ring_write(&f->lL, flush((xL[i] + xR[i]) * 0.5 + f->zR)); ring_write(&f->lR, flush(f->zL)); }   // the input enters left; the repeats cross
        else { ring_write(&f->lL, flush(xL[i] + f->zL)); ring_write(&f->lR, flush(xR[i] + f->zR)); }
        f->wL[i] = pL * m; f->wR[i] = pR * m;
    }
    f->d = 1 - 0.5 * m;
    f->n += n;
}

static void fx_changed(FX *f) {
    switch (f->kind) {
    case RACK_REVERB: reverb_changed(f); break;
    case RACK_HALL: hall_changed(f); break;
    case RACK_PLATE: plate_changed(f); break;
    default: delay_changed(f); break;
    }
}

static void fx_process(FX *f, const double *xL, const double *xR, int n) {
    switch (f->kind) {
    case RACK_REVERB: reverb_process(f, xL, xR, n); break;
    case RACK_HALL: hall_process(f, xL, xR, n); break;
    case RACK_PLATE: plate_process(f, xL, xR, n); break;
    default: delay_process(f, xL, xR, n); break;
    }
}

// ---- Slot: an effect in the chain, with its bypass crossfade and its fade for jumps ----

typedef struct {
    int used;
    uint32_t id;
    int type, on;
    double act, fade, step;
    int fdir, has_pend;
    double pend[RACK_MAX_PARAMS];
    double *mem;                        // the arena
    size_t mem_len;
    FX fx;
} Slot;

static void slot_init(Slot *s, uint32_t id, int type, double sr, const int *lowcpu) {
    Arena ar = {s->mem, 0, s->mem_len};
    s->used = 1; s->id = id; s->type = type;
    fx_init(&s->fx, type, sr, &ar, lowcpu);
    s->on = 0; s->act = 0; s->fade = 1; s->fdir = 0; s->has_pend = 0;
    s->step = 1 / (0.02 * sr);                   // 20 ms ramps
}

static void slot_set(Slot *s, const double *p, int on) {
    if (!s->fx.has_p) fx_setNow(&s->fx, p);
    else {
        const double *ref = s->has_pend ? s->pend : s->fx.p;
        int jumps = 0;
        for (int i = 0; i < 4 && MO_JUMP[s->type][i] >= 0; i++) { const int k = MO_JUMP[s->type][i]; if (p[k] != ref[k]) jumps = 1; }
        if (jumps && s->act > 0) { memcpy(s->pend, p, sizeof s->pend); s->has_pend = 1; s->fdir = -1; }
        else if (jumps) fx_setNow(&s->fx, p);
        else if (s->has_pend) memcpy(s->pend, p, sizeof s->pend);
        else fx_setTarget(&s->fx, p);
    }
    if (on && !s->on && s->act == 0) fx_clear(&s->fx);
    s->on = on;
}

static void slot_process(Slot *s, const double *xL, const double *xR, double *yL, double *yR, double *D, int n) {
    if (!s->on && s->act == 0) { memcpy(yL, xL, sizeof(double) * (size_t)n); memcpy(yR, xR, sizeof(double) * (size_t)n); return; }
    FX *f = &s->fx;
    fx_glide(f);
    fx_process(f, xL, xR, n);
    const double *wL = f->wL, *wR = f->wR, dd = 1 - f->d, tgt = s->on ? 1 : 0, st = s->step;
    for (int i = 0; i < n; i++) {
        if (s->act != tgt) s->act = tgt > s->act ? jmin(1, s->act + st) : jmax(0, s->act - st);
        if (s->fdir) {
            s->fade += s->fdir * st;
            if (s->fade <= 0) { s->fade = 0; if (s->has_pend) { fx_setNow(f, s->pend); fx_clear(f); s->has_pend = 0; } s->fdir = 1; }
            else if (s->fade >= 1) { s->fade = 1; s->fdir = 0; }
        }
        const double k = 1 - s->act * dd, w = s->act * s->fade;
        yL[i] = xL[i] * k + w * wL[i];
        yR[i] = xR[i] * k + w * wR[i];
        D[i] *= k;
    }
}

// ---- echo canceller ----

#define M (2 * N)

typedef struct {
    double sr;
    int rev[M];
    double cs[M / 2], sn[M / 2];
    Ring ref;                           // what was sent to the output
    double *refmem;
    double xt[M], tr[M], ti[M], er[M], ei[M], Pxx[M];
    double strength, suppress;
    int D;
    double Py, Pe, Pm, Po, g;
    int c;
    double peak, cyc_v;
    int peakAt, cyc_at;
    int learn;
    int P, Pmax, head;                  // partition p of X is at (head + p) % P; W is not rotated
    double *Xr, *Xi, *Wr, *Wi;          // Pmax x M each
} AEC;

static void fft(const AEC *A, double *re, double *im, int inv) {   // makeFFT(256)
    const int n = M;
    for (int i = 0; i < n; i++) { const int j = A->rev[i]; if (j > i) { double t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (int size = 2; size <= n; size <<= 1) {
        const int half = size >> 1, step = n / size;
        for (int i = 0; i < n; i += size) for (int j = 0; j < half; j++) {
            const int k = j * step, a = i + j, b = a + half;
            const double wr = A->cs[k], wi = inv ? A->sn[k] : -A->sn[k];
            const double tr = wr * re[b] - wi * im[b], ti = wr * im[b] + wi * re[b];
            re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
    }
    if (inv) for (int i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

static void aec_setTail(AEC *A, double ms) {
    int P = (int)jmax(1, ceil(ms / 1000 * A->sr / N));
    if (P > A->Pmax) P = A->Pmax;                // the JS has no ceiling; here the tail is held to the 200 ms of AEC_PARAMS
    if (P == A->P) return;
    A->P = P;
    const size_t bytes = sizeof(double) * (size_t)P * M;
    memset(A->Xr, 0, bytes); memset(A->Xi, 0, bytes); memset(A->Wr, 0, bytes); memset(A->Wi, 0, bytes);
    A->head = 0;
    A->c = 0;
}

static void aec_reset(AEC *A) {
    const size_t bytes = sizeof(double) * (size_t)A->P * M;
    memset(A->Xr, 0, bytes); memset(A->Xi, 0, bytes); memset(A->Wr, 0, bytes); memset(A->Wi, 0, bytes);
    memset(A->Pxx, 0, sizeof A->Pxx);
    A->Py = A->Pe = 0; A->peak = 0; A->cyc_v = 0; A->cyc_at = 0;
}

static void aec_process(AEC *A, const double *m, double *out, int n) {
    const int P = A->P;
    double *xt = A->xt, *tr = A->tr, *ti = A->ti, *er = A->er, *ei = A->ei, *Pxx = A->Pxx;
    // the delayed reference for this block: r[t] = o[t - N - D], all of it already sent
    for (int i = 0; i < N; i++) xt[i] = xt[i + N];
    for (int i = 0; i < N; i++) xt[N + i] = i < n ? ring_past(&A->ref, N + A->D - i) : 0;
    // its spectrum becomes partition 0; the older ones shift down
    A->head = (A->head + P - 1) % P;
    double *r0 = A->Xr + (size_t)A->head * M, *i0 = A->Xi + (size_t)A->head * M;
    for (int k = 0; k < M; k++) { r0[k] = xt[k]; i0[k] = 0; }
    fft(A, r0, i0, 0);
    double xe = 0;
    for (int k = 0; k < M; k++) { const double p = r0[k] * r0[k] + i0[k] * i0[k]; Pxx[k] = 0.85 * Pxx[k] + 0.15 * p; xe += p; }
    // the echo estimate
    memset(tr, 0, sizeof A->tr); memset(ti, 0, sizeof A->ti);
    for (int p = 0; p < P; p++) {
        const size_t xo = (size_t)((A->head + p) % P) * M, wo = (size_t)p * M;
        const double *Xr = A->Xr + xo, *Xi = A->Xi + xo, *Wr = A->Wr + wo, *Wi = A->Wi + wo;
        for (int k = 0; k < M; k++) { tr[k] += Wr[k] * Xr[k] - Wi[k] * Xi[k]; ti[k] += Wr[k] * Xi[k] + Wi[k] * Xr[k]; }
    }
    fft(A, tr, ti, 1);
    double py = 0, pe = 0, pm = 0;
    memset(er, 0, sizeof A->er); memset(ei, 0, sizeof A->ei);
    for (int i = 0; i < n; i++) {
        const double y = tr[N + i], e = m[i] - y;
        out[i] = e; er[N + i] = e;
        py += y * y; pe += e * e; pm += m[i] * m[i];
    }
    A->Py = 0.8 * A->Py + 0.2 * py; A->Pe = 0.8 * A->Pe + 0.2 * pe;
    // adaptation: full rate while learning, otherwise slowed while the mic holds more than the echo
    const double dt = A->learn > 0 ? 1 : jmax(0.02, A->Py / (A->Py + A->Pe + 1e-12));
    const double mu = 0.7 * A->strength * dt;
    if (xe > 1e-6 && mu > 0) {
        fft(A, er, ei, 0);
        const double delta = 1e-4 * M;
        for (int p = 0; p < P; p++) {
            const size_t xo = (size_t)((A->head + p) % P) * M, wo = (size_t)p * M;
            const double *Xr = A->Xr + xo, *Xi = A->Xi + xo;
            double *Wr = A->Wr + wo, *Wi = A->Wi + wo;
            for (int k = 0; k < M; k++) {
                const double g = mu / (P * Pxx[k] + delta);
                Wr[k] += g * (Xr[k] * er[k] + Xi[k] * ei[k]);   // conj(X) E
                Wi[k] += g * (Xr[k] * ei[k] - Xi[k] * er[k]);
            }
        }
        // constrain one partition a block to a causal filter of N taps, and watch where its largest tap is
        const int c = A->c;
        double *Wr = A->Wr + (size_t)c * M, *Wi = A->Wi + (size_t)c * M;
        fft(A, Wr, Wi, 1);
        for (int i = 0; i < N; i++) { const double a = fabs(Wr[i]); if (a > A->cyc_v) { A->cyc_v = a; A->cyc_at = c * N + i; } }
        for (int i = N; i < M; i++) Wr[i] = 0;
        memset(Wi, 0, sizeof(double) * M);
        fft(A, Wr, Wi, 0);
        A->c = (c + 1) % P;
        if (A->c == 0) { A->peak = A->cyc_v; A->peakAt = A->cyc_at; A->cyc_v = 0; A->cyc_at = 0; }
    }
    if (A->learn > 0) A->learn -= n;
    // residual suppression: one gain for the block, low while the error is mostly echo
    const double tg = 1 / (1 + A->suppress * A->Py / (A->Pe + 1e-12));
    double po = 0;
    for (int i = 0; i < n; i++) { A->g += (jmax(0.03, tg) - A->g) * (tg < A->g ? 0.05 : 0.01); out[i] *= A->g; po += out[i] * out[i]; }
    A->Pm = 0.9 * A->Pm + 0.1 * pm; A->Po = 0.9 * A->Po + 0.1 * po;
}

// ---- SPSC rings ----

enum { CMD_CHAIN = 1, CMD_AEC, CMD_MONITOR, CMD_DRY, CMD_BYPASS, CMD_CUT, CMD_LOWCPU, CMD_LEARN, CMD_MEASURE, CMD_GAIN, CMD_TONE, CMD_MUTE, CMD_LOWCUT };

typedef struct {
    int32_t type, count, i0, i1;
    double d[4];
    RackSlotDesc slots[RACK_MAX_SLOTS];
} RackCmd;

#define CMD_CAP 64
#define MET_CAP 64

// ---- the processor ----

struct Rack {
    double sr;
    Slot store[RACK_MAX_SLOTS];
    int order[RACK_MAX_SLOTS], nslots;
    AEC aec;
    double inGain;
    int engine_rack, aecOn, speaker, dry, bypass, cut, lowcpu, mute;
    double lc_tgt, lc_cur, lc_set, lc_b0, lc_b1, lc_b2, lc_a1, lc_a2, lc_z1, lc_z2;   // low cut: 0 is off
    double tail;
    double a0[N], a1[N], a2[N], a3[N], yR[N], e[N], D[N];
    double lim, rel;
    uint64_t blocks;
    double mx_in, mx_l, mx_r;
    int32_t noise;
    int hot, tone, gw_n;
    double toneT, cg, gw_pk, gw_ss;
    // measurement
    int meas_on, meas_i, meas_len, burst_len, starts[3], rec;
    float *mic[2], *burst;
    _Atomic int meas_ready;             // -1, or the index of a finished recording
    // FIFO for n not a multiple of N
    int fifo, fpos;
    float fin[N], foutL[N], foutR[N];
    // rings
    RackCmd cmds[CMD_CAP];
    _Atomic uint32_t cmd_w, cmd_r;
    RackMeters mets[MET_CAP];
    _Atomic uint32_t met_w, met_r;
    _Atomic uint32_t autocuts;
};

int rack_fx_nparams(RackFxType type) { return (type >= 0 && type < 4) ? NPARAMS[type] : 0; }
int rack_fx_defaults(RackFxType type, double p[RACK_MAX_PARAMS]) {
    if (type < 0 || type > 3) return 0;
    for (int i = 0; i < RACK_MAX_PARAMS; i++) p[i] = i < NPARAMS[type] ? DEFAULTS[type][i] : 0;
    return NPARAMS[type];
}

Rack *rack_create(double sampleRate) {
    Rack *r = calloc(1, sizeof *r);
    if (!r) return NULL;
    const double sr = sampleRate;
    r->sr = sr;
    size_t big = 0;
    for (int k = 0; k < 4; k++) { const size_t s = kind_doubles(k, sr); if (s > big) big = s; }
    for (int i = 0; i < RACK_MAX_SLOTS; i++) {
        r->store[i].mem = calloc(big, sizeof(double));
        r->store[i].mem_len = big;
        if (!r->store[i].mem) { rack_destroy(r); return NULL; }
    }
    // canceller
    AEC *A = &r->aec;
    A->sr = sr;
    for (int i = 0; i < M; i++) { int v = 0; for (int b = 0; b < 8; b++) v |= ((i >> b) & 1) << (7 - b); A->rev[i] = v; }
    for (int i = 0; i < M / 2; i++) { A->cs[i] = m_cos(2 * PI * i / M); A->sn[i] = m_sin(2 * PI * i / M); }
    A->refmem = calloc(1 << 16, sizeof(double));
    A->Pmax = (int)jmax(1, ceil(200.0 / 1000 * sr / N));
    const size_t pm = (size_t)A->Pmax * M;
    A->Xr = calloc(pm, sizeof(double)); A->Xi = calloc(pm, sizeof(double));
    A->Wr = calloc(pm, sizeof(double)); A->Wi = calloc(pm, sizeof(double));
    if (!A->refmem || !A->Xr || !A->Xi || !A->Wr || !A->Wi) { rack_destroy(r); return NULL; }
    A->ref.b = A->refmem; A->ref.m = (1 << 16) - 1; A->ref.w = 0;
    A->strength = 0.5; A->suppress = 0.6; A->D = 0; A->g = 1; A->P = 0;
    aec_setTail(A, 80);
    // measurement: the chirp is the same every time, so it is made here
    r->burst_len = (int)jround(0.01 * sr);
    r->meas_len = (int)jround(1.4 * sr);
    r->burst = calloc((size_t)r->burst_len, sizeof(float));
    r->mic[0] = calloc((size_t)r->meas_len, sizeof(float));
    r->mic[1] = calloc((size_t)r->meas_len, sizeof(float));
    if (!r->burst || !r->mic[0] || !r->mic[1]) { rack_destroy(r); return NULL; }
    {
        const int len = r->burst_len;
        for (int i = 0; i < len; i++) {
            const double t = i / sr, f0 = 1000, f1 = 8000, T = len / sr;
            r->burst[i] = (float)(0.5 * m_sin(2 * PI * (f0 * t + (f1 - f0) * t * t / (2 * T))) * (0.5 - 0.5 * m_cos(2 * PI * i / (len - 1))));
        }
        r->starts[0] = (int)jround(0 * sr); r->starts[1] = (int)jround(0.4 * sr); r->starts[2] = (int)jround(0.8 * sr);
    }
    atomic_init(&r->meas_ready, -1);
    atomic_init(&r->cmd_w, 0); atomic_init(&r->cmd_r, 0);
    atomic_init(&r->met_w, 0); atomic_init(&r->met_r, 0);
    atomic_init(&r->autocuts, 0);
    // the processor's constructor
    r->inGain = m_pow(10, 18.0 / 20);
    r->engine_rack = 1; r->aecOn = 1;
    r->lim = 1; r->rel = 1 - m_exp(-1 / (0.15 * sr));
    r->noise = 12345;
    r->cg = 1;
    return r;
}

void rack_destroy(Rack *r) {
    if (!r) return;
    for (int i = 0; i < RACK_MAX_SLOTS; i++) free(r->store[i].mem);
    free(r->aec.refmem); free(r->aec.Xr); free(r->aec.Xi); free(r->aec.Wr); free(r->aec.Wi);
    free(r->burst); free(r->mic[0]); free(r->mic[1]);
    free(r);
}

int rack_latency(const Rack *r) { return r->fifo ? N : 0; }

// ---- applying commands (audio thread) ----

static void apply_chain(Rack *r, const RackSlotDesc *d, int count) {
    if (count < 0) count = 0;
    if (count > RACK_MAX_SLOTS) count = RACK_MAX_SLOTS;
    int claimed[RACK_MAX_SLOTS] = {0}, map[RACK_MAX_SLOTS];
    for (int j = 0; j < count; j++) {            // a slot whose id is already in the chain keeps its state
        map[j] = -1;
        for (int i = 0; i < RACK_MAX_SLOTS; i++)
            if (r->store[i].used && !claimed[i] && r->store[i].id == d[j].id) { map[j] = i; claimed[i] = 1; break; }
    }
    for (int i = 0; i < RACK_MAX_SLOTS; i++) if (!claimed[i]) r->store[i].used = 0;
    for (int j = 0; j < count; j++) {
        if (map[j] >= 0) continue;
        int type = d[j].type;
        if (type < 0 || type > 3) type = RACK_REVERB;
        for (int i = 0; i < RACK_MAX_SLOTS; i++)
            if (!r->store[i].used) { slot_init(&r->store[i], d[j].id, type, r->sr, &r->lowcpu); map[j] = i; break; }
    }
    for (int j = 0; j < count; j++) { slot_set(&r->store[map[j]], d[j].params, d[j].on != 0); r->order[j] = map[j]; }
    r->nslots = count;
}

static void apply_cmd(Rack *r, const RackCmd *c) {
    AEC *A = &r->aec;
    switch (c->type) {
    case CMD_CHAIN: apply_chain(r, c->slots, c->count); break;
    case CMD_AEC: {
        r->engine_rack = c->i0; r->aecOn = c->i1;
        A->strength = c->d[0]; A->suppress = c->d[1]; r->tail = c->d[2];
        aec_setTail(A, r->lowcpu ? jmin(40, c->d[2]) : c->d[2]);
        const int D = (int)jmax(0, jround(c->d[3] / 1000 * r->sr));
        if (D != A->D) { A->D = D; aec_reset(A); A->learn = (int)jround(1.5 * r->sr); }
        break;
    }
    case CMD_MONITOR: { const int was = r->speaker; r->speaker = c->i0; if (r->speaker && !was) A->learn = (int)jround(1.5 * r->sr); break; }
    case CMD_DRY: r->dry = c->i0; break;
    case CMD_BYPASS: r->bypass = c->i0; break;
    case CMD_LOWCPU: r->lowcpu = c->i0; if (r->tail != 0) aec_setTail(A, c->i0 ? jmin(40, r->tail) : r->tail); break;
    case CMD_CUT: r->cut = c->i0; if (!c->i0) r->hot = 0; break;
    case CMD_LEARN: aec_reset(A); A->learn = (int)jround(1.5 * r->sr); break;
    case CMD_MEASURE: r->meas_on = 1; r->meas_i = 0; break;
    case CMD_GAIN: r->inGain = m_pow(10, c->d[0] / 20); break;
    case CMD_TONE: r->tone = (int)jround(2 * r->sr); break;
    case CMD_MUTE: r->mute = c->i0; break;
    case CMD_LOWCUT: r->lc_tgt = c->d[0] > 0 ? jmin(300, jmax(20, c->d[0])) : 0; break;
    default: break;
    }
}

static void drain_cmds(Rack *r) {
    uint32_t rd = atomic_load_explicit(&r->cmd_r, memory_order_relaxed);
    const uint32_t wr = atomic_load_explicit(&r->cmd_w, memory_order_acquire);
    while (rd != wr) { apply_cmd(r, &r->cmds[rd & (CMD_CAP - 1)]); rd++; }
    atomic_store_explicit(&r->cmd_r, rd, memory_order_release);
}

static void push_meters(Rack *r, const RackMeters *m) {
    const uint32_t w = atomic_load_explicit(&r->met_w, memory_order_relaxed);
    const uint32_t rd = atomic_load_explicit(&r->met_r, memory_order_acquire);
    if (w - rd >= MET_CAP) return;               // the reader is behind: drop this one
    r->mets[w & (MET_CAP - 1)] = *m;
    atomic_store_explicit(&r->met_w, w + 1, memory_order_release);
}

static inline double rnd(Rack *r) {
    r->noise = (int32_t)((uint32_t)r->noise * 1664525u + 1013904223u);
    return r->noise / 2147483648.0;
}

// low cut: a 12 dB/octave Butterworth high-pass on the mic, after the canceller and before the chain.
// The cutoff glides a quarter of the way to its target each block; turned off, it glides to 20 Hz, where the
// filter is close to transparent, and then drops out. (RackProcessor.lowcut)
static void lowcut(Rack *r, double *x, int n) {
    const double aim = r->lc_tgt > 0 ? r->lc_tgt : 20;
    if (r->lc_cur == 0) { if (r->lc_tgt == 0) return; r->lc_cur = 20; r->lc_z1 = 0; r->lc_z2 = 0; r->lc_set = 0; }
    if (r->lc_cur != aim) {
        r->lc_cur = fabs(aim - r->lc_cur) < 0.01 ? aim : r->lc_cur + (aim - r->lc_cur) * 0.25;
        if (r->lc_tgt == 0 && r->lc_cur == 20) { r->lc_cur = 0; return; }
    }
    if (r->lc_set != r->lc_cur) {
        const double w = 2 * PI * r->lc_cur / r->sr, c = m_cos(w), al = m_sin(w) * 0.7071067811865476, a0 = 1 + al;
        r->lc_b0 = (1 + c) / 2 / a0; r->lc_b1 = -(1 + c) / a0; r->lc_b2 = r->lc_b0; r->lc_a1 = -2 * c / a0; r->lc_a2 = (1 - al) / a0; r->lc_set = r->lc_cur;
    }
    double z1 = r->lc_z1, z2 = r->lc_z2;
    for (int i = 0; i < n; i++) { const double v = x[i], y = r->lc_b0 * v + z1; z1 = r->lc_b1 * v - r->lc_a1 * y + z2; z2 = r->lc_b2 * v - r->lc_a2 * y; x[i] = y; }
    r->lc_z1 = z1; r->lc_z2 = z2;
}

// RackProcessor.process for one block of N
static void rack_block(Rack *r, const float *inp, float *oL, float *oR) {
    const int n = N;
    AEC *A = &r->aec;
    double *m = r->a0;
    const double ig = r->inGain;                 // +18 dB by default
    for (int i = 0; i < n; i++) m[i] = inp ? inp[i] * ig : 0;
    double pin = 0; for (int i = 0; i < n; i++) pin = jmax(pin, fabs(m[i]));
    // echo canceller, on the speaker only
    const int cancel = r->speaker && r->engine_rack && r->aecOn;
    double *e = r->e;
    if (cancel) aec_process(A, m, e, n); else memcpy(e, m, sizeof(double) * n);
    lowcut(r, e, n);
    // the chain
    memcpy(r->a1, e, sizeof(double) * n); memcpy(r->a2, e, sizeof(double) * n);
    double *D = r->D;
    for (int i = 0; i < n; i++) D[i] = 1;
    double *b0 = r->a1, *b1 = r->a2, *b2 = r->a3, *b3 = r->yR;
    if (!r->bypass) for (int j = 0; j < r->nslots; j++) {
        slot_process(&r->store[r->order[j]], b0, b1, b2, b3, D, n);
        double *t0 = b0, *t1 = b1; b0 = b2; b1 = b3; b2 = t0; b3 = t1;
    }
    double *L = b0, *R = b1;
    if (!r->dry && !r->bypass) for (int i = 0; i < n; i++) { L[i] -= D[i] * e[i]; R[i] -= D[i] * e[i]; }
    if (r->speaker) for (int i = 0; i < n; i++) { const double v = 0.5 * (L[i] + R[i]); L[i] = v; R[i] = v; }
    // measurement and learning replace the rack's output
    if (r->meas_on) {
        float *mic = r->mic[r->rec];
        for (int i = 0; i < n; i++) {
            const int t = r->meas_i + i;
            if (t < r->meas_len) mic[t] = (float)m[i];
            double v = 0;
            for (int s = 0; s < 3; s++) if (t >= r->starts[s] && t < r->starts[s] + r->burst_len) v = r->burst[t - r->starts[s]];
            L[i] = v; R[i] = v;
        }
        r->meas_i += n;
        if (r->meas_i >= r->meas_len) {
            atomic_store_explicit(&r->meas_ready, r->rec, memory_order_release);
            r->rec ^= 1;
            r->meas_on = 0;
        }
    } else if (cancel && A->learn > 0) {
        for (int i = 0; i < n; i++) { const double v = 0.05 * rnd(r); L[i] = v; R[i] = v; }
    }
    // test tone: 440 Hz at -12 dBFS for 2 s, in place of everything else
    if (r->tone > 0) {
        for (int i = 0; i < n; i++) { r->toneT = r->toneT + 1; const double v = 0.25 * m_sin(2 * PI * 440 * r->toneT / r->sr); L[i] = v; R[i] = v; }
        r->tone -= n; r->cut = 0; r->hot = 0;
    }
    // a sample that is not a finite number (a diverged canceller) silences the block and clears the
    // canceller, its reference, the effects and the limiter, which would otherwise hold it for good
    {
        int bad = 0;
        for (int i = 0; i < n; i++) if (!isfinite(L[i]) || !isfinite(R[i])) { bad = 1; break; }
        if (bad) {
            for (int i = 0; i < n; i++) { L[i] = 0; R[i] = 0; }
            aec_reset(A); ring_clear(&A->ref);
            memset(A->xt, 0, sizeof A->xt); A->g = 1; A->Pm = A->Po = 0;
            for (int j = 0; j < r->nslots; j++) fx_clear(&r->store[r->order[j]].fx);
            r->lim = 1; r->gw_pk = 0; r->gw_ss = 0;
            r->lc_z1 = 0; r->lc_z2 = 0;
        }
    }
    // feedback guard: howl-round is loud and close to a sine (peak over RMS near 1.41). Measured over
    // 16 blocks; loud and sine-like (under 1.6) for 0.5 s cuts the output.
    for (int i = 0; i < n; i++) { const double v = 0.5 * (L[i] + R[i]); r->gw_ss += v * v; if (fabs(v) > r->gw_pk) r->gw_pk = fabs(v); }
    r->gw_n += n;
    if (r->gw_n >= 16 * N) {
        const double rms = sqrt(r->gw_ss / r->gw_n);
        const int hot = r->gw_pk > 0.5 && rms > 0 && r->gw_pk / rms < 1.6;
        r->hot = hot ? r->hot + r->gw_n : (int)jmax(0, r->hot - 2 * r->gw_n);
        r->gw_pk = 0; r->gw_ss = 0; r->gw_n = 0;
    }
    if (!r->cut && r->hot > 0.5 * r->sr) { r->cut = 1; atomic_fetch_add_explicit(&r->autocuts, 1, memory_order_release); }
    // Cut fades the output to silence over 5 ms; a safety limiter at -0.45 dBFS, instant attack, 150 ms release
    // with the output set to none the same fade holds it silent, except for a measurement or the test tone
    const double ct = r->cut || (r->mute && !r->meas_on && !(r->tone > 0)) ? 0 : 1, cs = 1 / (0.005 * r->sr);
    double pl = 0, pr = 0;
    for (int i = 0; i < n; i++) {
        if (r->cg != ct) r->cg = ct > r->cg ? jmin(1, r->cg + cs) : jmax(0, r->cg - cs);
        const double pki = jmax(fabs(L[i]), fabs(R[i])), tg = pki > 0.95 ? 0.95 / pki : 1;
        if (tg < r->lim) r->lim = tg; else r->lim += (tg - r->lim) * r->rel;
        const double l = L[i] * r->lim * r->cg, rr = R[i] * r->lim * r->cg;
        oL[i] = (float)l; oR[i] = (float)rr;
        ring_write(&A->ref, 0.5 * (l + rr));
        pl = jmax(pl, fabs(l)); pr = jmax(pr, fabs(rr));
    }
    // meters, every 12 blocks
    r->mx_in = jmax(r->mx_in, pin); r->mx_l = jmax(r->mx_l, pl); r->mx_r = jmax(r->mx_r, pr);
    if (++r->blocks % 12 == 0) {
        const int live = cancel && A->peak > 0.05 && A->learn <= 0;
        RackMeters mt;
        memset(&mt, 0, sizeof mt);
        mt.in = (float)r->mx_in; mt.outL = (float)r->mx_l; mt.outR = (float)r->mx_r;
        mt.has_cut = (uint8_t)cancel;
        mt.cut_db = cancel ? (float)(10 * log10((A->Pm + 1e-12) / (A->Po + 1e-12))) : 0;
        mt.has_live = (uint8_t)live;
        mt.live_ms = live ? (float)((N + A->D + A->peakAt) / r->sr * 1000) : 0;
        mt.learning = (uint8_t)(cancel && A->learn > 0);
        mt.measuring = (uint8_t)r->meas_on;
        mt.autocut_count = atomic_load_explicit(&r->autocuts, memory_order_relaxed);
        mt.block = r->blocks;
        push_meters(r, &mt);
        r->mx_in = r->mx_l = r->mx_r = 0;
    }
}

void rack_process(Rack *r, const float *in, float *outL, float *outR, int n) {
    drain_cmds(r);
    if (n <= 0) return;
    if (!r->fifo && n % N == 0) {
        for (int off = 0; off < n; off += N) rack_block(r, in ? in + off : NULL, outL + off, outR + off);
        return;
    }
    r->fifo = 1;                                 // from here on: 128 samples of latency
    for (int i = 0; i < n; i++) {
        outL[i] = r->foutL[r->fpos]; outR[i] = r->foutR[r->fpos];
        r->fin[r->fpos] = in ? in[i] : 0;
        if (++r->fpos == N) { rack_block(r, r->fin, r->foutL, r->foutR); r->fpos = 0; }
    }
}

// ---- commands (control thread) ----

static int push_cmd(Rack *r, const RackCmd *c) {
    const uint32_t w = atomic_load_explicit(&r->cmd_w, memory_order_relaxed);
    const uint32_t rd = atomic_load_explicit(&r->cmd_r, memory_order_acquire);
    if (w - rd >= CMD_CAP) return 0;
    r->cmds[w & (CMD_CAP - 1)] = *c;
    atomic_store_explicit(&r->cmd_w, w + 1, memory_order_release);
    return 1;
}
static int simple(Rack *r, int type, int i0, double d0) { RackCmd c; memset(&c, 0, sizeof c); c.type = type; c.i0 = i0; c.d[0] = d0; return push_cmd(r, &c); }

int rack_cmd_chain(Rack *r, const RackSlotDesc *slots, int count) {
    RackCmd c; memset(&c, 0, sizeof c);
    c.type = CMD_CHAIN;
    c.count = count < 0 ? 0 : count > RACK_MAX_SLOTS ? RACK_MAX_SLOTS : count;
    for (int i = 0; i < c.count; i++) c.slots[i] = slots[i];
    return push_cmd(r, &c);
}
int rack_cmd_aec(Rack *r, int engine_rack, int on, double strength, double suppress, double tail_ms, double path_ms) {
    RackCmd c; memset(&c, 0, sizeof c);
    c.type = CMD_AEC; c.i0 = engine_rack != 0; c.i1 = on != 0;
    c.d[0] = strength; c.d[1] = suppress; c.d[2] = tail_ms; c.d[3] = path_ms;
    return push_cmd(r, &c);
}
int rack_cmd_monitor(Rack *r, int speaker) { return simple(r, CMD_MONITOR, speaker != 0, 0); }
int rack_cmd_dry(Rack *r, int on) { return simple(r, CMD_DRY, on != 0, 0); }
int rack_cmd_bypass(Rack *r, int on) { return simple(r, CMD_BYPASS, on != 0, 0); }
int rack_cmd_cut(Rack *r, int on) { return simple(r, CMD_CUT, on != 0, 0); }
int rack_cmd_lowcpu(Rack *r, int on) { return simple(r, CMD_LOWCPU, on != 0, 0); }
int rack_cmd_learn(Rack *r) { return simple(r, CMD_LEARN, 0, 0); }
int rack_cmd_measure(Rack *r) { return simple(r, CMD_MEASURE, 0, 0); }
int rack_cmd_gain(Rack *r, double in_db) { return simple(r, CMD_GAIN, 0, in_db); }
int rack_cmd_tone(Rack *r) { return simple(r, CMD_TONE, 0, 0); }
int rack_cmd_mute(Rack *r, int on) { return simple(r, CMD_MUTE, on != 0, 0); }
int rack_cmd_lowcut(Rack *r, double hz) { return simple(r, CMD_LOWCUT, 0, hz); }

// ---- results ----

int rack_meters_pop(Rack *r, RackMeters *out) {
    const uint32_t rd = atomic_load_explicit(&r->met_r, memory_order_relaxed);
    const uint32_t w = atomic_load_explicit(&r->met_w, memory_order_acquire);
    if (rd == w) return 0;
    *out = r->mets[rd & (MET_CAP - 1)];
    atomic_store_explicit(&r->met_r, rd + 1, memory_order_release);
    return 1;
}

uint32_t rack_autocut_count(const Rack *r) { return atomic_load_explicit((_Atomic uint32_t *)&r->autocuts, memory_order_acquire); }

void rack_measure_sizes(const Rack *r, int *mic_len, int *burst_len) { if (mic_len) *mic_len = r->meas_len; if (burst_len) *burst_len = r->burst_len; }

int rack_measure_take(Rack *r, float *mic, int mic_cap, float *burst, int burst_cap, int starts[3]) {
    const int idx = atomic_exchange_explicit(&r->meas_ready, -1, memory_order_acq_rel);
    if (idx < 0) return 0;
    // the audio thread records the next measurement into the other buffer, so this one is stable
    // unless two more measurements finish while it is being copied (each takes 1.4 s)
    const int nm = mic_cap < r->meas_len ? mic_cap : r->meas_len;
    if (mic) memcpy(mic, r->mic[idx], sizeof(float) * (size_t)nm);
    if (burst) memcpy(burst, r->burst, sizeof(float) * (size_t)(burst_cap < r->burst_len ? burst_cap : r->burst_len));
    if (starts) { starts[0] = r->starts[0]; starts[1] = r->starts[1]; starts[2] = r->starts[2]; }
    return nm;
}

int rack_measure_lag(const float *mic, int mic_len, const float *burst, int burst_len,
                     const int starts[3], double sr, double *ms, int *ok_out) {
    const int maxLag = (int)jround(0.35 * sr);
    int lags[3], ok = 0;
    for (int si = 0; si < 3; si++) {
        const int s = starts[si];
        double best = 0, sum = 0; int at = -1, cnt = 0;
        for (int lag = 0; lag < maxLag; lag++) {
            const int o = s + lag;
            if (o + burst_len > mic_len) break;
            double c = 0;
            for (int j = 0; j < burst_len; j++) c += (double)mic[o + j] * burst[j];
            c = fabs(c); sum += c; cnt++;
            if (c > best) { best = c; at = lag; }
        }
        if (at >= 0 && best > 8 * (sum / jmax(1, cnt))) lags[ok++] = at;
    }
    if (ok_out) *ok_out = ok;
    if (!ok) { if (ms) *ms = 0; return -1; }
    for (int i = 1; i < ok; i++) for (int j = i; j > 0 && lags[j - 1] > lags[j]; j--) { const int t = lags[j]; lags[j] = lags[j - 1]; lags[j - 1] = t; }
    const int L = lags[ok / 2];
    if (ms) *ms = L / sr * 1000;
    return L;
}
