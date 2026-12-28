// Vector Rack: the iOS audio path. Copyright (C) 2026 David M. Berry. SPDX-License-Identifier: GPL-3.0-or-later
#include "rackio.h"
#include <AudioToolbox/AudioToolbox.h>
#include <stdlib.h>
#include <string.h>

#define MAXN 4096

struct RackIO {
    AudioUnit unit;
    Rack *rack;
    double sr;
    float in[MAXN], r[MAXN];
};

static OSStatus render(void *ref, AudioUnitRenderActionFlags *flags, const AudioTimeStamp *ts,
                       UInt32 bus, UInt32 n, AudioBufferList *out) {
    RackIO *x = (RackIO *)ref;
    (void)bus;
    if (n > MAXN) n = MAXN;
    AudioBufferList bl;
    bl.mNumberBuffers = 1;
    bl.mBuffers[0].mNumberChannels = 1;
    bl.mBuffers[0].mDataByteSize = n * sizeof(float);
    bl.mBuffers[0].mData = x->in;
    if (AudioUnitRender(x->unit, flags, ts, 1, n, &bl) != noErr) memset(x->in, 0, n * sizeof(float));
    float *L = (float *)out->mBuffers[0].mData;
    float *R = out->mNumberBuffers > 1 ? (float *)out->mBuffers[1].mData : x->r;
    if (x->rack) rack_process(x->rack, x->in, L, R, (int)n);
    else { memset(L, 0, n * sizeof(float)); if (R != x->r) memset(R, 0, n * sizeof(float)); }
    return noErr;
}

RackIO *rackio_create(void) { return (RackIO *)calloc(1, sizeof(RackIO)); }

int rackio_start(RackIO *x, double sr) {
    if (x->unit) rackio_stop(x);
    if (!x->rack || x->sr != sr) { if (x->rack) rack_destroy(x->rack); x->rack = rack_create(sr); x->sr = sr; }
    AudioComponentDescription d = { kAudioUnitType_Output, kAudioUnitSubType_RemoteIO, kAudioUnitManufacturer_Apple, 0, 0 };
    AudioComponent c = AudioComponentFindNext(NULL, &d);
    if (!c || AudioComponentInstanceNew(c, &x->unit) != noErr) return 1;
    UInt32 one = 1;
    AudioUnitSetProperty(x->unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &one, sizeof(one));
    AudioUnitSetProperty(x->unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Output, 0, &one, sizeof(one));
    // float32, non-interleaved: stereo to the output, mono from the mic
    AudioStreamBasicDescription f = {0};
    f.mSampleRate = sr; f.mFormatID = kAudioFormatLinearPCM;
    f.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked | kAudioFormatFlagIsNonInterleaved;
    f.mBitsPerChannel = 32; f.mFramesPerPacket = 1; f.mBytesPerFrame = 4; f.mBytesPerPacket = 4;
    f.mChannelsPerFrame = 2;
    if (AudioUnitSetProperty(x->unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &f, sizeof(f)) != noErr) return 2;
    f.mChannelsPerFrame = 1;
    if (AudioUnitSetProperty(x->unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &f, sizeof(f)) != noErr) return 3;
    UInt32 maxf = MAXN;
    AudioUnitSetProperty(x->unit, kAudioUnitProperty_MaximumFramesPerSlice, kAudioUnitScope_Global, 0, &maxf, sizeof(maxf));
    AURenderCallbackStruct cb = { render, x };
    if (AudioUnitSetProperty(x->unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &cb, sizeof(cb)) != noErr) return 4;
    if (AudioUnitInitialize(x->unit) != noErr) return 5;
    if (AudioOutputUnitStart(x->unit) != noErr) return 6;
    return 0;
}

void rackio_stop(RackIO *x) {
    if (!x->unit) return;
    AudioOutputUnitStop(x->unit);
    AudioUnitUninitialize(x->unit);
    AudioComponentInstanceDispose(x->unit);
    x->unit = NULL;
}

void rackio_destroy(RackIO *x) { if (!x) return; rackio_stop(x); if (x->rack) rack_destroy(x->rack); free(x); }

Rack *rackio_rack(RackIO *x) { return x->rack; }
