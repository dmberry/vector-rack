// Presets from Abliterator's data/presets/fx.json (reverb, plate, hall, delay), measured there over eleven inputs.
export const PRESETS = {
 "reverb": [
  {
   "name": "Small Room",
   "params": {
    "size": 0.5,
    "damp": 0.6,
    "predelay": 5,
    "mix": 0.2
   },
   "tip": "A short, damped room close behind the sound"
  },
  {
   "name": "Wood Room",
   "params": {
    "size": 1.0,
    "damp": 0.5,
    "predelay": 10,
    "mix": 0.25
   },
   "tip": "A one-second room with a soft top"
  },
  {
   "name": "Bright Chamber",
   "params": {
    "size": 1.8,
    "damp": 0.2,
    "predelay": 15,
    "mix": 0.3
   },
   "tip": "A chamber that keeps its highs"
  },
  {
   "name": "Dark Hall",
   "params": {
    "size": 4.0,
    "damp": 0.8,
    "predelay": 30,
    "mix": 0.35
   },
   "tip": "A four-second tail with the highs taken out"
  },
  {
   "name": "Cathedral",
   "params": {
    "size": 9.0,
    "damp": 0.45,
    "predelay": 60,
    "mix": 0.45
   },
   "tip": "A nine-second tail that starts 60 ms after the sound"
  },
  {
   "name": "Endless Wash",
   "params": {
    "size": 20.0,
    "damp": 0.6,
    "predelay": 80,
    "mix": 0.6
   },
   "tip": "The longest tail, mixed over the dry sound"
  },
  {
   "name": "Far Away",
   "params": {
    "size": 3.0,
    "damp": 0.9,
    "predelay": 120,
    "mix": 0.7
   },
   "tip": "Mostly wet and dark, so the sound sits in the distance"
  }
 ],
 "plate": [
  {
   "name": "Tight Plate",
   "params": {
    "colour": 0,
    "decay": 0.5,
    "size": 0.5,
    "damp": 0.4,
    "predelay": 0,
    "mod": 0.2,
    "mix": 0.2
   },
   "tip": "A short, small plate that thickens without a tail"
  },
  {
   "name": "Vocal Plate",
   "params": {
    "colour": 0,
    "decay": 1.8,
    "size": 1.0,
    "damp": 0.35,
    "predelay": 20,
    "mod": 0.4,
    "mix": 0.25
   },
   "tip": "A medium plate with 20 ms pre-delay"
  },
  {
   "name": "Snare Plate",
   "params": {
    "colour": 1,
    "decay": 1.2,
    "size": 0.7,
    "damp": 0.2,
    "predelay": 0,
    "mod": 0.3,
    "mix": 0.3
   },
   "tip": "A bright 1980s plate, short and close"
  },
  {
   "name": "80s Plate",
   "params": {
    "colour": 1,
    "decay": 2.5,
    "size": 1.2,
    "damp": 0.3,
    "predelay": 10,
    "mod": 0.5,
    "mix": 0.3
   },
   "tip": "The 1980s colour at a two-and-a-half-second decay"
  },
  {
   "name": "70s Plate",
   "params": {
    "colour": 2,
    "decay": 3.0,
    "size": 1.0,
    "damp": 0.45,
    "predelay": 15,
    "mod": 0.6,
    "mix": 0.35
   },
   "tip": "The 1970s colour: band-limited to 10 kHz, with more wander"
  },
  {
   "name": "Wide Plate",
   "params": {
    "colour": 0,
    "decay": 4.0,
    "size": 2.0,
    "damp": 0.25,
    "predelay": 30,
    "mod": 0.8,
    "mix": 0.4
   },
   "tip": "The largest plate, strongly modulated"
  },
  {
   "name": "Frozen Plate",
   "params": {
    "colour": 0,
    "decay": 20.0,
    "size": 1.6,
    "damp": 0.5,
    "predelay": 0,
    "mod": 0.7,
    "mix": 0.6
   },
   "tip": "A twenty-second decay that holds the sound like a pad"
  }
 ],
 "hall": [
  {
   "name": "Chamber Hall",
   "params": {
    "colour": 0,
    "size": 1.5,
    "damp": 0.45,
    "predelay": 12,
    "mod": 0.4,
    "mix": 0.25
   },
   "tip": "A small hall, a second and a half"
  },
  {
   "name": "Concert Hall",
   "params": {
    "colour": 0,
    "size": 2.8,
    "damp": 0.5,
    "predelay": 25,
    "mod": 0.5,
    "mix": 0.3
   },
   "tip": "A concert hall at a little under three seconds"
  },
  {
   "name": "80s Hall",
   "params": {
    "colour": 1,
    "size": 3.5,
    "damp": 0.35,
    "predelay": 30,
    "mod": 0.6,
    "mix": 0.35
   },
   "tip": "The 1980s colour, its highs dying faster than its lows"
  },
  {
   "name": "70s Hall",
   "params": {
    "colour": 2,
    "size": 4.0,
    "damp": 0.55,
    "predelay": 40,
    "mod": 0.6,
    "mix": 0.35
   },
   "tip": "The 1970s colour: band-limited, with a fast random wobble"
  },
  {
   "name": "Dark Arena",
   "params": {
    "colour": 0,
    "size": 6.0,
    "damp": 0.85,
    "predelay": 50,
    "mod": 0.5,
    "mix": 0.4
   },
   "tip": "A six-second hall with the highs taken out"
  },
  {
   "name": "Still Air",
   "params": {
    "colour": 0,
    "size": 8.0,
    "damp": 0.3,
    "predelay": 0,
    "mod": 0.0,
    "mix": 0.45
   },
   "tip": "A long, bright hall with no modulation"
  },
  {
   "name": "Vast Space",
   "params": {
    "colour": 0,
    "size": 14.0,
    "damp": 0.55,
    "predelay": 90,
    "mod": 0.8,
    "mix": 0.5
   },
   "tip": "A fourteen-second hall, starting 90 ms late"
  }
 ],
 "delay": [
  {
   "name": "Haas Wide",
   "params": {
    "time": 20,
    "feedback": 0.0,
    "damp": 0.0,
    "pingpong": 1,
    "mix": 0.4
   },
   "tip": "One 20 ms repeat on the left only, which widens the sound"
  },
  {
   "name": "Slapback",
   "params": {
    "time": 90,
    "feedback": 0.1,
    "damp": 0.3,
    "pingpong": 0,
    "mix": 0.3
   },
   "tip": "A single short echo, 90 ms"
  },
  {
   "name": "Tape Echo",
   "params": {
    "time": 280,
    "feedback": 0.55,
    "damp": 0.75,
    "pingpong": 0,
    "mix": 0.45
   },
   "tip": "Repeats at 280 ms that darken as they fade"
  },
  {
   "name": "Dotted Eighth",
   "params": {
    "time": 375,
    "feedback": 0.35,
    "damp": 0.4,
    "pingpong": 1,
    "mix": 0.3
   },
   "tip": "375 ms, a dotted eighth at 120 bpm, crossing left and right"
  },
  {
   "name": "Quarter Echo",
   "params": {
    "time": 500,
    "feedback": 0.45,
    "damp": 0.45,
    "pingpong": 0,
    "mix": 0.4
   },
   "tip": "500 ms, a quarter note at 120 bpm"
  },
  {
   "name": "Dub Throw",
   "params": {
    "time": 750,
    "feedback": 0.7,
    "damp": 0.65,
    "pingpong": 1,
    "mix": 0.45
   },
   "tip": "Long, dark repeats that cross the stereo field"
  },
  {
   "name": "Infinite Loop",
   "params": {
    "time": 1200,
    "feedback": 0.9,
    "damp": 0.5,
    "pingpong": 1,
    "mix": 0.4
   },
   "tip": "1.2 s repeats that take a long time to fade"
  }
 ]
};
