// Vector Rack: Math.sin, cos, exp, log and pow as V8 computes them (fdlibm), so that the C port
// matches the worklet bit for bit. The platform libm differs from fdlibm by one ulp on a few
// per cent of arguments, which a closed loop (speaker, mic, canceller) can amplify.
// SPDX-License-Identifier: GPL-3.0-or-later (the fdlibm parts keep Sun's notice, in jsmath.c)

#ifndef VECTOR_RACK_JSMATH_H
#define VECTOR_RACK_JSMATH_H

double js_sin(double x);
double js_cos(double x);
double js_exp(double x);
double js_log(double x);
double js_pow(double x, double y);

#endif
