// Vector Rack: the rack's audio DSP in C11, ported from rack-worklet.js for a native app's audio thread.
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Threads. rack_process runs on the audio thread. The rack_cmd_* functions push fixed-size commands
// into a lock-free single-producer single-consumer ring; call them from one control thread only.
// Commands are applied at the start of the next rack_process call, in the order pushed, as the
// worklet applies port messages between render quanta. Meters come back through a second SPSC ring
// (rack_meters_pop), the measurement recording through a double buffer (rack_measure_take), and the
// feedback guard's auto-cut through a counter (rack_autocut_count). Read these from one thread only.
//
// rack_process does no allocation, locking, syscalls or printing. Everything is allocated by
// rack_create.
//
// Block size. The worklet works in 128-sample blocks (the AEC block, the 30 ms glides, the meter
// and feedback-guard windows are all per block). When every call's n is a multiple of 128,
// rack_process runs the blocks directly and adds no latency. The first call whose n is not a
// multiple of 128 switches the rack, for the rest of its life, to a FIFO that adds 128 samples of
// latency (one block of silence is inserted at the switch). The canceller measures its path through
// whatever latency there is, so it is unaffected apart from needing a new Measure.
//
// Build. The arithmetic follows the JavaScript operation by operation in double precision. Compile
// without -ffast-math. The source sets `#pragma clang fp contract(off)` so that a*b+c is not fused
// into an FMA (V8 never fuses); with another compiler pass -ffp-contract=off.

#ifndef VECTOR_RACK_H
#define VECTOR_RACK_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define RACK_BLOCK 128          // the worklet's render quantum
#define RACK_MAX_SLOTS 8        // MAX_FX in app.js
#define RACK_MAX_PARAMS 7
#define RACK_MAX_N 4096         // largest n per rack_process call

typedef struct Rack Rack;

// ---- effect types and their parameters, in the order and units of TYPES in app.js ----

typedef enum { RACK_REVERB = 0, RACK_PLATE = 1, RACK_HALL = 2, RACK_DELAY = 3 } RackFxType;

enum {                                  // reverb: 4 params
    RACK_REVERB_SIZE = 0,               // Decay, s, 0.3..20, default 4 (log)
    RACK_REVERB_DAMP = 1,               // 0..1, default 0.5
    RACK_REVERB_PREDELAY = 2,           // ms, 0..200, default 20
    RACK_REVERB_MIX = 3,                // 0..1, default 1
    RACK_REVERB_NPARAMS = 4
};
enum {                                  // plate: 7 params
    RACK_PLATE_DECAY = 0,               // s, 0.2..20, default 2.5 (log)
    RACK_PLATE_SIZE = 1,                // 0.5..2, default 1
    RACK_PLATE_PREDELAY = 2,            // ms, 0..200, default 10
    RACK_PLATE_DAMP = 3,                // 0..1, default 0.3
    RACK_PLATE_MOD = 4,                 // 0..1, default 0.5
    RACK_PLATE_MIX = 5,                 // 0..1, default 1
    RACK_PLATE_COLOUR = 6,              // 0 2020s, 1 1980s, 2 1970s
    RACK_PLATE_NPARAMS = 7
};
enum {                                  // hall: 6 params
    RACK_HALL_SIZE = 0,                 // Decay, s, 0.3..20, default 3 (log)
    RACK_HALL_DAMP = 1,                 // 0..1, default 0.5
    RACK_HALL_PREDELAY = 2,             // ms, 0..200, default 20
    RACK_HALL_MOD = 3,                  // 0..1, default 0.5
    RACK_HALL_MIX = 4,                  // 0..1, default 1
    RACK_HALL_COLOUR = 5,               // 0 2020s, 1 1980s, 2 1970s
    RACK_HALL_NPARAMS = 6
};
enum {                                  // delay: 5 params
    RACK_DELAY_TIME = 0,                // ms, 20..1500, default 375 (log)
    RACK_DELAY_FEEDBACK = 1,            // 0..0.95, default 0.4
    RACK_DELAY_DAMP = 2,                // 0..1, default 0.4
    RACK_DELAY_MIX = 3,                 // 0..1, default 1
    RACK_DELAY_PINGPONG = 4,            // 0 or 1 (>= 0.5 is on), default 1
    RACK_DELAY_NPARAMS = 5
};

int rack_fx_nparams(RackFxType type);
// Fills p with the defaults of TYPES in app.js; returns the number of params.
int rack_fx_defaults(RackFxType type, double p[RACK_MAX_PARAMS]);

// One effect in the chain. id is the app's stable identity for the slot: a slot whose id is in
// the previous chain keeps its state (tails, glides); a new id gets a fresh effect.
typedef struct {
    uint32_t id;
    int32_t type;                       // RackFxType
    int32_t on;
    double params[RACK_MAX_PARAMS];     // the first rack_fx_nparams(type) are used
} RackSlotDesc;

// ---- lifecycle and processing ----

Rack *rack_create(double sampleRate);   // NULL on allocation failure
void rack_destroy(Rack *rack);

// in: n mono samples, or NULL for silence. outL, outR: n samples each (may not alias in).
// n from 1 to RACK_MAX_N; see "Block size" above.
void rack_process(Rack *rack, const float *in, float *outL, float *outR, int n);

// Samples of latency rack_process adds: 0, or RACK_BLOCK once the FIFO is in use.
int rack_latency(const Rack *rack);

// ---- commands (control thread; each returns 1 if queued, 0 if the command ring was full) ----

// The whole chain, in order (the worklet's 'chain' message). count 0..RACK_MAX_SLOTS.
int rack_cmd_chain(Rack *rack, const RackSlotDesc *slots, int count);
// The canceller ('aec'): engine_rack 1 for the rack's own canceller, 0 for Safari's (here: none);
// strength 0..1, suppress 0..1, tail_ms 20..200, path_ms 0..150 (as AEC_PARAMS in app.js).
int rack_cmd_aec(Rack *rack, int engine_rack, int on, double strength, double suppress, double tail_ms, double path_ms);
int rack_cmd_monitor(Rack *rack, int speaker);   // 1 speaker (mono out, canceller on), 0 headphones
int rack_cmd_dry(Rack *rack, int on);            // 1 keeps the dry mic in the output
int rack_cmd_bypass(Rack *rack, int on);         // skip the chain
int rack_cmd_cut(Rack *rack, int on);            // fade the output to silence over 5 ms
int rack_cmd_lowcpu(Rack *rack, int on);         // linear reads of modulated delays, canceller tail held to 40 ms
int rack_cmd_learn(Rack *rack);                  // reset the canceller and learn for 1.5 s
int rack_cmd_measure(Rack *rack);                // three chirps, mic recorded for 1.4 s
int rack_cmd_gain(Rack *rack, double in_db);     // input gain in dB (default +18)
int rack_cmd_tone(Rack *rack);                   // 440 Hz at -12 dBFS for 2 s
int rack_cmd_mute(Rack *rack, int on);           // 1 holds the output silent (output: none), except a measurement or the tone
int rack_cmd_lowcut(Rack *rack, double hz);      // high-pass on the mic, 20-300 Hz; 0 is off

// ---- results (one reader thread) ----

typedef struct {                        // the worklet's 'meters' message, every 12 blocks
    float in, outL, outR;               // linear peaks since the last message
    float cut_db;                       // canceller reduction, valid if has_cut
    float live_ms;                      // live round trip from the canceller, valid if has_live
    uint8_t has_cut, has_live, learning, measuring;
    uint32_t autocut_count;             // auto-cuts so far (the 'autocut' message)
    uint64_t block;                     // blocks processed when this was sent
} RackMeters;

int rack_meters_pop(Rack *rack, RackMeters *out);   // 1 if one was waiting
uint32_t rack_autocut_count(const Rack *rack);      // increments on each auto-cut; the app should then show CUT on

// The measurement ('measure' message). Returns the number of mic samples copied (Round(1.4 sr)) if
// a finished recording was waiting, else 0. burst gets Round(0.01 sr) samples, starts 3 offsets.
// mic_cap and burst_cap are the buffer sizes; rack_measure_sizes gives what is needed.
int rack_measure_take(Rack *rack, float *mic, int mic_cap, float *burst, int burst_cap, int starts[3]);
void rack_measure_sizes(const Rack *rack, int *mic_len, int *burst_len);

// finishMeasure in app.js, for any thread but the audio thread. Returns the round-trip lag in
// samples (median over the clicks that came back) or -1 if none did; *ms gets it in ms, *ok the
// number of clicks found (0..3). The app's auto path is max(0, (lag - 128 - 64) / sr * 1000) ms.
int rack_measure_lag(const float *mic, int mic_len, const float *burst, int burst_len,
                     const int starts[3], double sr, double *ms, int *ok);

#ifdef __cplusplus
}
#endif
#endif
