// Vector Rack: parity test and timing for the C port against the worklet's reference renders.
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later
//
//   node ios/RackDSP/test/ref.js                                  (references at 48 kHz in _tmp/ios-ref)
//   SR=44100 node ios/RackDSP/test/ref.js _tmp/ios-ref/sr44100    (and at other rates)
//   clang -O2 -std=c11 -ffp-contract=off -I ios/RackDSP ios/RackDSP/rack.c ios/RackDSP/test/harness.c -o _tmp/ios-ref/harness
//   clang -O2 -std=c11 -ffp-contract=off -DRACK_V8_MATH -I ios/RackDSP ios/RackDSP/rack.c ios/RackDSP/jsmath.c \
//         ios/RackDSP/test/harness.c -o _tmp/ios-ref/harness-v8  (V8's sin, cos, exp, log, pow)
//   _tmp/ios-ref/harness _tmp/ios-ref [names]     parity, every scenario in index.txt (or those named)
//   _tmp/ios-ref/harness --bench                  timing of light and heavy racks against real time
// Environment: DUMP=1 writes the C output as NAME.c.outL.f32 beside the reference; VERBOSE=1 prints
// the first meter messages that disagree.
//
// For each scenario it replays the script through the rack_cmd_* API, renders with rack_process,
// and reports the largest absolute difference from the reference output, and whether the meters,
// auto-cut and measurement messages agree. Exits 1 if any scenario differs by 1e-6 or more.

#define _POSIX_C_SOURCE 200809L
#include "rack.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define NB RACK_BLOCK
#define MAXMSG 256
#define MAXTOK 128

typedef struct { int block, ntok; char cmd[16]; double v[MAXTOK]; } Msg;

typedef struct {
    int blocks, lag, ntaps, nmsg;
    double sr;
    char calls[16];
    double taps[256];
    Msg msg[MAXMSG];
} Script;

static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec + t.tv_nsec * 1e-9; }

static float *load_f32(const char *path, long *count) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END); long n = ftell(f) / 4; fseek(f, 0, SEEK_SET);
    float *b = malloc(sizeof(float) * (size_t)(n ? n : 1));
    if (fread(b, 4, (size_t)n, f) != (size_t)n) { fclose(f); free(b); return NULL; }
    fclose(f);
    *count = n;
    return b;
}

static int load_script(const char *path, Script *s) {
    FILE *f = fopen(path, "r");
    if (!f) return 0;
    memset(s, 0, sizeof *s);
    static char line[65536];
    while (fgets(line, sizeof line, f)) {
        char *save = NULL, *tok = strtok_r(line, " \n", &save);
        if (!tok) continue;
        if (!strcmp(tok, "sr")) s->sr = strtod(strtok_r(NULL, " \n", &save), NULL);
        else if (!strcmp(tok, "blocks")) s->blocks = atoi(strtok_r(NULL, " \n", &save));
        else if (!strcmp(tok, "calls")) snprintf(s->calls, sizeof s->calls, "%s", strtok_r(NULL, " \n", &save));
        else if (!strcmp(tok, "room")) {
            s->lag = atoi(strtok_r(NULL, " \n", &save)); s->ntaps = atoi(strtok_r(NULL, " \n", &save));
            for (int k = 0; k < s->ntaps; k++) s->taps[k] = strtod(strtok_r(NULL, " \n", &save), NULL);
        } else if (!strcmp(tok, "msg")) {
            Msg *m = &s->msg[s->nmsg++];
            m->block = atoi(strtok_r(NULL, " \n", &save));
            snprintf(m->cmd, sizeof m->cmd, "%s", strtok_r(NULL, " \n", &save));
            while ((tok = strtok_r(NULL, " \n", &save)) && m->ntok < MAXTOK) m->v[m->ntok++] = strtod(tok, NULL);
        }
    }
    fclose(f);
    return 1;
}

static void send(Rack *r, const Msg *m) {
    const char *c = m->cmd;
    if (!strcmp(c, "chain")) {
        RackSlotDesc d[RACK_MAX_SLOTS];
        memset(d, 0, sizeof d);
        int count = (int)m->v[0], at = 1;
        for (int j = 0; j < count; j++) {
            d[j].id = (uint32_t)m->v[at++]; d[j].type = (int)m->v[at++]; d[j].on = (int)m->v[at++];
            const int np = (int)m->v[at++];
            for (int k = 0; k < np; k++) d[j].params[k] = m->v[at++];
        }
        rack_cmd_chain(r, d, count);
    } else if (!strcmp(c, "aec")) rack_cmd_aec(r, (int)m->v[0], (int)m->v[1], m->v[2], m->v[3], m->v[4], m->v[5]);
    else if (!strcmp(c, "monitor")) { rack_cmd_monitor(r, (int)m->v[0]); rack_cmd_mute(r, m->ntok > 1 && m->v[1] != 0); }
    else if (!strcmp(c, "lowcut")) rack_cmd_lowcut(r, m->v[0]);
    else if (!strcmp(c, "dry")) rack_cmd_dry(r, (int)m->v[0]);
    else if (!strcmp(c, "bypass")) rack_cmd_bypass(r, (int)m->v[0]);
    else if (!strcmp(c, "cut")) rack_cmd_cut(r, (int)m->v[0]);
    else if (!strcmp(c, "lowcpu")) rack_cmd_lowcpu(r, (int)m->v[0]);
    else if (!strcmp(c, "learn")) rack_cmd_learn(r);
    else if (!strcmp(c, "measure")) rack_cmd_measure(r);
    else if (!strcmp(c, "gain")) rack_cmd_gain(r, m->v[0]);
    else if (!strcmp(c, "tone")) rack_cmd_tone(r);
    else fprintf(stderr, "unknown message %s\n", c);
}

// meters from the reference events file
typedef struct { long block; double in, l, r, cut, live; int has_cut, has_live, learning, measuring; } RefMet;

static int close_enough(double a, double b, double rel) { if (isnan(a) || isnan(b)) return isnan(a) && isnan(b); return fabs(a - b) <= rel * fmax(fabs(a), fabs(b)) + 1e-30; }

static int run(const char *dir, const char *name, double *audio_s, double *cpu_s) {
    char p[1024];
    Script *s = calloc(1, sizeof *s);
    snprintf(p, sizeof p, "%s/%s.script", dir, name);
    if (!load_script(p, s)) { printf("%-20s no script\n", name); free(s); return 1; }
    long ns, nl, nr;
    snprintf(p, sizeof p, "%s/%s.src.f32", dir, name); float *src = load_f32(p, &ns);
    snprintf(p, sizeof p, "%s/%s.outL.f32", dir, name); float *refL = load_f32(p, &nl);
    snprintf(p, sizeof p, "%s/%s.outR.f32", dir, name); float *refR = load_f32(p, &nr);
    if (!src || !refL || !refR) { printf("%-20s missing files\n", name); return 1; }
    const long T = (long)s->blocks * NB;
    float *outL = calloc((size_t)T, sizeof(float)), *outR = calloc((size_t)T, sizeof(float)), *in = calloc((size_t)T, sizeof(float));
    RackMeters *mets = calloc((size_t)s->blocks / 12 + 8, sizeof(RackMeters));
    int nmets = 0;

    if (s->sr <= 0) s->sr = 48000;
    Rack *r = rack_create(s->sr);
    const int fifo = !strcmp(s->calls, "fifo"), one = !strcmp(s->calls, "one");
    double cpu = 0;
    int mi = 0;
    if (fifo) {                                  // messages at block 0 only; odd call sizes; output 128 samples late
        while (mi < s->nmsg && s->msg[mi].block == 0) send(r, &s->msg[mi++]);
        static const int sizes[] = {100, 333, 57, 511, 128, 1000, 7, 4096, 250};
        long t = 0; int si = 0;
        while (t < T) {
            int n = sizes[si++ % 9]; if (t + n > T) n = (int)(T - t);
            const double t0 = now();
            rack_process(r, src + t, outL + t, outR + t, n);
            cpu += now() - t0;
            RackMeters m; while (rack_meters_pop(r, &m)) mets[nmets++] = m;
            t += n;
        }
    } else {
        long b = 0;
        while (b < s->blocks) {
            while (mi < s->nmsg && s->msg[mi].block == b) send(r, &s->msg[mi++]);
            long nb = 1;
            if (!one) {                          // as many blocks as reach the next message, up to RACK_MAX_N
                const long next = mi < s->nmsg ? s->msg[mi].block : s->blocks;
                nb = next - b; if (nb > RACK_MAX_N / NB) nb = RACK_MAX_N / NB;
            }
            for (long i = 0; i < nb * NB; i++) {
                const long t = b * NB + i;
                double acc = 0;
                for (int k = 0; k < s->ntaps; k++) { const long j = t - s->lag - k; if (j >= 0) acc += s->taps[k] * outL[j]; }
                in[t] = (float)(src[t] + acc);
            }
            const double t0 = now();
            rack_process(r, in + b * NB, outL + b * NB, outR + b * NB, (int)(nb * NB));
            cpu += now() - t0;
            RackMeters m; while (rack_meters_pop(r, &m)) mets[nmets++] = m;
            b += nb;
        }
    }

    if (getenv("DUMP")) {                     // DUMP=1 writes the C output beside the reference, as NAME.c.outL.f32
        snprintf(p, sizeof p, "%s/%s.c.outL.f32", dir, name); FILE *o = fopen(p, "wb"); if (o) { fwrite(outL, 4, (size_t)T, o); fclose(o); }
        snprintf(p, sizeof p, "%s/%s.c.outR.f32", dir, name); o = fopen(p, "wb"); if (o) { fwrite(outR, 4, (size_t)T, o); fclose(o); }
    }
    // audio
    double dmax = 0; long at = -1;
    const long shift = fifo ? NB : 0;
    long nans = 0;                               // NaN in both counts as equal; NaN in one only as a difference of infinity
    for (long t = 0; t + shift < T; t++) {
        const float cl = outL[t + shift], cr = outR[t + shift];
        double dl = fabs((double)cl - refL[t]), dr = fabs((double)cr - refR[t]);
        if (isnan(cl) || isnan(refL[t])) { dl = (isnan(cl) && isnan(refL[t])) ? 0 : INFINITY; nans++; }
        if (isnan(cr) || isnan(refR[t])) dr = (isnan(cr) && isnan(refR[t])) ? 0 : INFINITY;
        const double d = dl > dr ? dl : dr;
        if (d > dmax) { dmax = d; at = t; }
    }
    double lead = 0;
    if (fifo) for (long t = 0; t < NB; t++) lead = fmax(lead, fmax(fabs(outL[t]), fabs(outR[t])));
    long first = -1;
    for (long t = 0; t + shift < T && first < 0; t++) {
        const double dl = fabs((double)outL[t + shift] - refL[t]), dr = fabs((double)outR[t + shift] - refR[t]);
        const int nl = isnan(outL[t + shift]) != isnan(refL[t]), nr = isnan(outR[t + shift]) != isnan(refR[t]);
        if (dl > 1e-6 || dr > 1e-6 || nl || nr) first = t;
    }

    // events
    snprintf(p, sizeof p, "%s/%s.events.txt", dir, name);
    FILE *ef = fopen(p, "r");
    int nref = 0, met_bad = 0, ref_autocuts = 0; long ref_measure_block = -1;
    char line[4096];
    double met_worst = 0;
    while (ef && fgets(line, sizeof line, ef)) {
        if (!strncmp(line, "meters", 6)) {
            RefMet m; memset(&m, 0, sizeof m);
            char cut[64], live[64];
            sscanf(line, "meters %ld %lf %lf %lf %63s %63s %d %d", &m.block, &m.in, &m.l, &m.r, cut, live, &m.learning, &m.measuring);
            m.has_cut = cut[0] != 'x'; m.cut = m.has_cut ? strtod(cut, NULL) : 0;
            m.has_live = live[0] != 'x'; m.live = m.has_live ? strtod(live, NULL) : 0;
            if (fifo) { nref++; continue; }       // the FIFO run's blocks are not aligned to the reference's
            if (nref >= nmets) { met_bad++; nref++; continue; }
            const RackMeters *c = &mets[nref++];
            const double rel = 2e-7;              // the C meters are float
            int ok = (long)c->block == m.block && c->has_cut == m.has_cut && c->has_live == m.has_live && c->learning == m.learning && c->measuring == m.measuring;
            ok = ok && close_enough(c->in, m.in, rel) && close_enough(c->outL, m.l, rel) && close_enough(c->outR, m.r, rel);
            if (m.has_cut) {
                if (isnan(m.cut) || isnan(c->cut_db)) ok = ok && isnan(m.cut) && isnan(c->cut_db);
                else { ok = ok && fabs(c->cut_db - m.cut) < 1e-4 * fmax(1, fabs(m.cut)); met_worst = fmax(met_worst, fabs(c->cut_db - m.cut)); }
            }
            if (m.has_live) ok = ok && close_enough(c->live_ms, m.live, 1e-6);
            if (!ok && met_bad < 2 && getenv("VERBOSE")) printf("    meter mismatch at block %ld: C in %.9g l %.9g r %.9g cut %d %.9g live %d %.9g learn %d meas %d; ref in %.9g l %.9g r %.9g cut %d %.9g live %d %.9g learn %d meas %d\n", m.block, c->in, c->outL, c->outR, c->has_cut, c->cut_db, c->has_live, c->live_ms, c->learning, c->measuring, m.in, m.l, m.r, m.has_cut, m.cut, m.has_live, m.live, m.learning, m.measuring);
            if (!ok) met_bad++;
        } else if (!strncmp(line, "autocut", 7)) ref_autocuts++;
        else if (!strncmp(line, "measure", 7)) sscanf(line, "measure %ld", &ref_measure_block);
    }
    if (ef) fclose(ef);
    if (!fifo && nref != nmets) met_bad += abs(nref - nmets);
    const unsigned c_autocuts = rack_autocut_count(r);

    // measurement
    char meas[160] = "";
    if (ref_measure_block >= 0) {
        int mlen, blen; rack_measure_sizes(r, &mlen, &blen);
        float *mic = calloc((size_t)mlen, sizeof(float)), *burst = calloc((size_t)blen, sizeof(float));
        int starts[3];
        const int got = rack_measure_take(r, mic, mlen, burst, blen, starts);
        long nm; snprintf(p, sizeof p, "%s/%s.mic.f32", dir, name); float *rmic = load_f32(p, &nm);
        double md = -1; int lagc = -2, lagr = -2, okc = 0, okr = 0; double msc = 0, msr = 0;
        if (got && rmic && nm == mlen) {
            md = 0; for (int i = 0; i < mlen; i++) md = fmax(md, fabs((double)mic[i] - rmic[i]));
            lagc = rack_measure_lag(mic, mlen, burst, blen, starts, s->sr, &msc, &okc);
            lagr = rack_measure_lag(rmic, mlen, burst, blen, starts, s->sr, &msr, &okr);
        }
        snprintf(meas, sizeof meas, "  measure: mic diff %.3g, lag C %d (%d clicks, %.2f ms) ref %d", md, lagc, okc, msc, lagr);
        free(mic); free(burst); free(rmic);
    }

    const double secs = (double)T / s->sr;
    *audio_s += secs; *cpu_s += cpu;
    printf("%-20s %-4s max|diff| %.3g%s  first>1e-6 %s  meters %d/%d ok (cut dB worst %.2g)  autocut %u/%d%s  %.0fx real time%s\n",
           name, s->calls, dmax, at >= 0 ? "" : "", first < 0 ? "none" : "at", met_bad ? nref - met_bad : nref, nref, met_worst,
           c_autocuts, ref_autocuts, fifo ? "" : "", secs / cpu, meas);
    if (first >= 0) printf("    first sample over 1e-6: %ld (block %ld), largest at %ld\n", first, first / NB, at);
    if (nans) printf("    NaN in %ld samples of the left output (reference and C alike unless max|diff| is inf)\n", nans);
    if (fifo) printf("    FIFO: latency %d samples, largest |out| in the first block %.3g\n", rack_latency(r), lead);
    const int bad = dmax >= 1e-6 || met_bad || (int)c_autocuts != ref_autocuts;
    rack_destroy(r);
    free(src); free(refL); free(refR); free(outL); free(outR); free(in); free(mets); free(s);
    return bad;
}

// a heavy rack: eight effects (halls and plates in the 1980s and 1970s colours), the canceller on
// the speaker with a 200 ms tail, against real time
static void bench(void) {
    const double sr = 48000, secs = 30;
    const long T = (long)(secs * sr);
    float *in = malloc(sizeof(float) * (size_t)T), *L = malloc(sizeof(float) * (size_t)T), *R = malloc(sizeof(float) * (size_t)T);
    uint32_t s = 1;
    for (long i = 0; i < T; i++) { s = s * 1664525u + 1013904223u; in[i] = (float)(0.02 * sin(2 * 3.141592653589793 * 220 * i / sr) + 0.01 * ((double)s / 4294967296.0 - 0.5)); }
    const char *names[] = {"plate+delay, headphones", "plate+delay, speaker+AEC 80 ms", "8 effects, speaker+AEC 200 ms", "8 effects, speaker+AEC 200 ms, Low CPU"};
    for (int cfg = 0; cfg < 4; cfg++) {
        Rack *r = rack_create(sr);
        RackSlotDesc d[8]; memset(d, 0, sizeof d);
        int count;
        if (cfg < 2) {
            count = 2;
            d[0].id = 1; d[0].type = RACK_PLATE; d[0].on = 1; rack_fx_defaults(RACK_PLATE, d[0].params);
            d[1].id = 2; d[1].type = RACK_DELAY; d[1].on = 1; rack_fx_defaults(RACK_DELAY, d[1].params);
        } else {
            count = 8;
            for (int j = 0; j < 8; j++) {
                const int type = (j % 2) ? RACK_PLATE : RACK_HALL;
                d[j].id = (uint32_t)j + 1; d[j].type = type; d[j].on = 1; rack_fx_defaults(type, d[j].params);
                d[j].params[type == RACK_PLATE ? RACK_PLATE_COLOUR : RACK_HALL_COLOUR] = 1 + (j / 2) % 2;
                d[j].params[type == RACK_PLATE ? RACK_PLATE_MIX : RACK_HALL_MIX] = 0.3;
            }
        }
        rack_cmd_chain(r, d, count);
        if (cfg >= 1) { rack_cmd_aec(r, 1, 1, 0.5, 0.6, cfg == 1 ? 80 : 200, 4); rack_cmd_monitor(r, 1); }
        if (cfg == 3) rack_cmd_lowcpu(r, 1);
        const int n = 128;
        double worst = 0;
        const double t0 = now();
        for (long t = 0; t + n <= T; t += n) {
            const double a = now();
            rack_process(r, in + t, L + t, R + t, n);
            const double b = now() - a; if (b > worst && t > 48000) worst = b;
            RackMeters m; while (rack_meters_pop(r, &m)) {}
        }
        const double cpu = now() - t0;
        printf("%-42s %6.1fx real time  (%.1f%% of one core; worst 128-sample block %.0f us of %.0f us)\n", names[cfg], secs / cpu, 100 * cpu / secs, worst * 1e6, n / sr * 1e6);
        rack_destroy(r);
    }
    free(in); free(L); free(R);
}

int main(int argc, char **argv) {
    if (argc > 1 && !strcmp(argv[1], "--bench")) { bench(); return 0; }
    const char *dir = argc > 1 ? argv[1] : "_tmp/ios-ref";
    char p[1024]; snprintf(p, sizeof p, "%s/index.txt", dir);
    FILE *f = fopen(p, "r");
    if (!f) { fprintf(stderr, "no %s: run node ios/RackDSP/test/ref.js first\n", p); return 2; }
    char name[256];
    int bad = 0, total = 0;
    double audio = 0, cpu = 0;
    while (fscanf(f, "%255s", name) == 1) {
        if (argc > 2 && !strstr(argv[2], name)) continue;
        bad += run(dir, name, &audio, &cpu); total++;
    }
    fclose(f);
    printf("\n%d of %d scenarios within 1e-6 with matching events; %.1f s of audio in %.3f s (%.0fx real time)\n", total - bad, total, audio, cpu, audio / cpu);
    return bad ? 1 : 0;
}
