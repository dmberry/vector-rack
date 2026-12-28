// Vector Rack: the iOS audio path. Copyright (C) 2026 David M. Berry. SPDX-License-Identifier: GPL-3.0-or-later
//
// One RemoteIO unit. Its output callback pulls the mic (bus 1) with AudioUnitRender, runs the rack
// and writes the speaker or headphones (bus 0), all in the same callback, so input and output share
// one hardware buffer and nothing sits between them.
#pragma once
#include "../RackDSP/rack.h"

typedef struct RackIO RackIO;

RackIO *rackio_create(void);
// Starts the unit at the session's sample rate (call after the AVAudioSession is active). 0 on success.
int rackio_start(RackIO *io, double sampleRate);
void rackio_stop(RackIO *io);
void rackio_destroy(RackIO *io);
// The rack the callback runs, for sending commands and reading meters from the main thread.
Rack *rackio_rack(RackIO *io);
