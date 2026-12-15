#pragma once
#include <juce_audio_basics/juce_audio_basics.h>

/**
 * The DAW's timeline at the moment the capture began, so parts written from
 * SheetSage2's real-time MIDI land on the project's beats and bars.
 * Positions are in quarter notes from the start of the project.
 */
struct Grid
{
    bool fromHost = false;
    double bpm = 120.0;
    double startPpq = 0.0; // where the first captured sample played
    double barPpq = 0.0;   // a bar line at or before startPpq
    int numerator = 4, denominator = 4;

    juce::var toVar() const;
    static Grid fromVar (const juce::var&);
};

/**
 * Writes a backing arrangement as MIDI from what SheetSage2 heard: drums,
 * bass, keys and a pad that follow its chords, plus its melody, all placed on
 * the DAW's grid. Runs on the CPU in milliseconds, so the feel can change
 * without another transcription.
 */
namespace Arranger
{
    juce::StringArray feels();

    struct Result
    {
        juce::Array<juce::File> files;
        juce::String notice; // a tempo mismatch worth telling the user about
        juce::String error;
    };

    /** Reads SheetSage2's files from `source` and writes the parts into `out`. */
    Result write (const juce::File& source, const juce::File& out, const Grid&, const juce::String& feel);
}
