#include "Arranger.h"
#include <cmath>
#include <vector>

juce::var Grid::toVar() const
{
    auto object = std::make_unique<juce::DynamicObject>();
    object->setProperty ("fromHost", fromHost);
    object->setProperty ("bpm", bpm);
    object->setProperty ("startPpq", startPpq);
    object->setProperty ("barPpq", barPpq);
    object->setProperty ("numerator", numerator);
    object->setProperty ("denominator", denominator);
    return juce::var (object.release());
}

Grid Grid::fromVar (const juce::var& value)
{
    Grid grid;
    if (! value.isObject())
        return grid;
    grid.fromHost = value.getProperty ("fromHost", false);
    grid.bpm = value.getProperty ("bpm", 120.0);
    grid.startPpq = value.getProperty ("startPpq", 0.0);
    grid.barPpq = value.getProperty ("barPpq", 0.0);
    grid.numerator = value.getProperty ("numerator", 4);
    grid.denominator = value.getProperty ("denominator", 4);
    return grid;
}

namespace
{
    constexpr int ticksPerQuarter = 960, drumChannel = 10;
    // General MIDI drum notes.
    constexpr int kickDrum = 36, sideStick = 37, snareDrum = 38, closedHat = 42, crashCymbal = 49;

    struct Note { double start, end; int pitch, velocity; };
    struct Track { juce::String name; std::vector<Note> notes; };

    /** Every track with notes, timed in seconds as SheetSage2 heard them. */
    std::vector<Track> readMidi (const juce::File& file)
    {
        std::vector<Track> tracks;
        juce::FileInputStream in (file);
        juce::MidiFile midi;
        if (! in.openedOk() || ! midi.readFrom (in))
            return tracks;
        midi.convertTimestampTicksToSeconds();
        for (int t = 0; t < midi.getNumTracks(); ++t)
        {
            auto sequence = *midi.getTrack (t);
            sequence.updateMatchedPairs();
            Track track;
            for (const auto* event : sequence)
            {
                const auto& message = event->message;
                if (message.isTrackNameEvent())
                    track.name = message.getTextFromTextMetaEvent();
                else if (message.isNoteOn())
                {
                    const auto end = event->noteOffObject != nullptr ? event->noteOffObject->message.getTimeStamp()
                                                                     : message.getTimeStamp() + 0.25;
                    track.notes.push_back ({ message.getTimeStamp(), end, message.getNoteNumber(), message.getVelocity() });
                }
            }
            if (! track.notes.empty())
                tracks.push_back (std::move (track));
        }
        return tracks;
    }

    struct Chord
    {
        double start, end; // quarter notes, on the grid
        int root;          // pitch class of the lowest note SheetSage2 voiced
        std::vector<int> classes;
        std::vector<int> voicing; // filled in once the chords are known
    };

    struct Hit { double at, length; int velocity; bool fifth = false; };

    /** A feel: where each instrument plays inside one bar, in beats. */
    struct Feel
    {
        std::vector<Hit> kick, snare, hat, bass, keys;
        int snareNote = snareDrum, crashEvery = 8, padVelocity = 55;
        bool arpeggio = false;
    };

    Feel feelFor (const juce::String& name, int beats)
    {
        Feel f;
        const auto everyHalf = [&] (int on, int off) { std::vector<Hit> hits; for (int i = 0; i < beats * 2; ++i) hits.push_back ({ i * 0.5, 0.25, i % 2 == 0 ? on : off }); return hits; };
        const auto everyBeat = [&] (int velocity, double length) { std::vector<Hit> hits; for (int i = 0; i < beats; ++i) hits.push_back ({ (double) i, length, i == 0 ? velocity + 12 : velocity }); return hits; };

        if (beats == 4)
        {
            if (name == "Ballad")
            {
                f.kick = { { 0, .25, 85 }, { 2.5, .25, 60 } };
                f.snare = { { 2, .25, 70 } };
                f.snareNote = sideStick;
                f.hat = everyBeat (50, .25);
                f.bass = { { 0, 2, 85 }, { 2, 2, 75 } };
                f.arpeggio = true;
                f.crashEvery = 0;
                f.padVelocity = 60;
            }
            else if (name == "Rock")
            {
                f.kick = { { 0, .25, 110 }, { 1.5, .25, 90 }, { 2, .25, 105 } };
                f.snare = { { 1, .25, 110 }, { 3, .25, 110 } };
                f.hat = everyHalf (92, 72);
                for (int i = 0; i < 8; ++i)
                    f.bass.push_back ({ i * 0.5, .45, i % 2 == 0 ? 100 : 85 });
                f.keys = { { 0, 1.9, 95 }, { 2, 1.9, 88 } };
                f.crashEvery = 4;
                f.padVelocity = 45;
            }
            else // Pop
            {
                f.kick = { { 0, .25, 100 }, { 2, .25, 92 }, { 2.5, .25, 70 } };
                f.snare = { { 1, .25, 96 }, { 3, .25, 96 } };
                f.hat = everyHalf (76, 56);
                f.bass = { { 0, 1.5, 100 }, { 1.5, .5, 80 }, { 2, 1, 95 }, { 3, .5, 85, true }, { 3.5, .5, 80 } };
                f.keys = { { 0, .9, 85 }, { 1, .9, 65 }, { 2, .9, 80 }, { 3, .9, 65 } };
            }
        }
        else if (beats == 3)
        {
            const auto loud = name == "Rock" ? 15 : name == "Ballad" ? -15 : 0;
            f.kick = { { 0, .25, 95 + loud } };
            f.hat = { { 0, .25, 70 + loud }, { 1, .25, 58 + loud }, { 2, .25, 58 + loud } };
            f.bass = { { 0, 2, 92 + loud }, { 2, 1, 72 + loud, true } };
            f.keys = { { 1, .9, 68 + loud }, { 2, .9, 62 + loud } };
            f.arpeggio = name == "Ballad";
            f.crashEvery = name == "Rock" ? 4 : 0;
        }
        else
        {
            // Other metres: a pulse on every beat, the backbeat halfway through the bar.
            f.kick = { { 0, .25, 95 } };
            if (beats >= 2)
                f.snare = { { (double) (beats / 2), .25, 85 } };
            f.hat = everyBeat (62, .25);
            f.bass = { { 0, (double) beats, 90 } };
            f.keys = everyBeat (68, .9);
            f.arpeggio = name == "Ballad";
        }
        return f;
    }

    /** The bass's note for a pitch class: E1 to D#2. */
    int bassPitch (int pitchClass) { return 28 + ((pitchClass - 4 + 12) % 12); }

    /** Chord tones stacked close between G3 and C6, choosing the inversion nearest the last chord. */
    std::vector<int> voice (const std::vector<int>& classes, double& centre)
    {
        std::vector<int> best;
        double bestDistance = 1e9;
        for (size_t first = 0; first < classes.size(); ++first)
        {
            std::vector<int> notes;
            int pitch = 55 + ((classes[first] - 55 % 12 + 12) % 12);
            notes.push_back (pitch);
            for (size_t i = 1; i < classes.size(); ++i)
            {
                const auto pc = classes[(first + i) % classes.size()];
                pitch += (pc - pitch % 12 + 12) % 12;
                if (pitch == notes.back())
                    pitch += 12;
                notes.push_back (pitch);
            }
            if (notes.back() > 84)
                continue;
            double mean = 0;
            for (auto n : notes)
                mean += n;
            mean /= (double) notes.size();
            if (std::abs (mean - centre) < bestDistance)
            {
                bestDistance = std::abs (mean - centre);
                best = notes;
            }
        }
        if (! best.empty())
        {
            double mean = 0;
            for (auto n : best)
                mean += n;
            centre = mean / (double) best.size();
        }
        return best;
    }

    struct Part
    {
        juce::String name;
        int channel, program;
        juce::MidiMessageSequence notes;
        int count = 0;

        void add (double start, double length, int pitch, int velocity)
        {
            if (start < 0 || length <= 0)
                return;
            const auto on = juce::roundToInt (start * ticksPerQuarter);
            // Ends a little early, so a repeated note never switches its successor off.
            const auto off = juce::jmax (on + 10, juce::roundToInt ((start + length) * ticksPerQuarter) - 10);
            notes.addEvent (juce::MidiMessage::noteOn (channel, juce::jlimit (0, 127, pitch), (juce::uint8) juce::jlimit (1, 127, velocity)), on);
            notes.addEvent (juce::MidiMessage::noteOff (channel, juce::jlimit (0, 127, pitch)), off);
            ++count;
        }
    };

    bool writeFile (const juce::File& file, const Grid& grid, const std::vector<const Part*>& parts)
    {
        juce::MidiFile midi;
        midi.setTicksPerQuarterNote (ticksPerQuarter);
        juce::MidiMessageSequence meta;
        meta.addEvent (juce::MidiMessage::tempoMetaEvent (juce::roundToInt (60000000.0 / grid.bpm)), 0);
        meta.addEvent (juce::MidiMessage::timeSignatureMetaEvent (grid.numerator, grid.denominator), 0);
        midi.addTrack (meta);
        for (const auto* part : parts)
        {
            juce::MidiMessageSequence track;
            track.addEvent (juce::MidiMessage::textMetaEvent (3, part->name), 0);
            if (part->channel != drumChannel)
                track.addEvent (juce::MidiMessage::programChange (part->channel, part->program), 0);
            track.addSequence (part->notes, 0);
            track.updateMatchedPairs();
            midi.addTrack (track);
        }
        juce::TemporaryFile temporary (file);
        {
            juce::FileOutputStream out (temporary.getFile());
            if (! out.openedOk() || ! midi.writeTo (out, 1))
                return false;
        }
        return temporary.overwriteTargetFileWithTemporary();
    }

    /** The tempo and metre SheetSage2 wrote into its ABC, e.g. "Q:1/4=127" and "M:3/4". */
    void readAbc (const juce::File& file, double& bpm, int& numerator, int& denominator)
    {
        juce::StringArray lines;
        lines.addLines (file.loadFileAsString());
        for (const auto& line : lines)
        {
            if (line.startsWith ("Q:"))
                bpm = (line.containsChar ('=') ? line.fromFirstOccurrenceOf ("=", false, false) : line.substring (2)).getDoubleValue();
            else if (line.startsWith ("M:") && line.containsChar ('/'))
            {
                numerator = line.substring (2).upToFirstOccurrenceOf ("/", false, false).getIntValue();
                denominator = line.fromFirstOccurrenceOf ("/", false, false).getIntValue();
            }
        }
    }
}

juce::StringArray Arranger::feels()
{
    return { "Pop", "Ballad", "Rock" };
}

Arranger::Result Arranger::write (const juce::File& source, const juce::File& out, const Grid& host, const juce::String& feelName)
{
    Result result;

    // SheetSage2's chords and melody, in seconds from the start of the capture.
    std::vector<Note> chordNotes, melody;
    for (const auto& track : readMidi (source.getChildFile ("chords.mid")))
        chordNotes.insert (chordNotes.end(), track.notes.begin(), track.notes.end());
    auto melodyFile = source.getChildFile ("melody.mid");
    if (! melodyFile.existsAsFile())
        melodyFile = source.getChildFile ("transcription.mid");
    for (const auto& track : readMidi (melodyFile))
        if (! track.name.equalsIgnoreCase ("Chords"))
            melody.insert (melody.end(), track.notes.begin(), track.notes.end());
    if (chordNotes.empty())
    {
        result.error = "SheetSage2 heard no chords to arrange. Try a longer part, or one with clearer harmony.";
        return result;
    }
    std::sort (chordNotes.begin(), chordNotes.end(), [] (const Note& a, const Note& b) { return a.start < b.start; });

    double heardBpm = 0;
    int abcNumerator = 4, abcDenominator = 4;
    readAbc (source.getChildFile ("score.abc"), heardBpm, abcNumerator, abcDenominator);

    // Without a DAW's timeline (the standalone app), use the tempo SheetSage2 heard,
    // with a bar line at the first chord.
    auto grid = host;
    if (! grid.fromHost)
    {
        grid.bpm = heardBpm > 20 ? heardBpm : 120.0;
        grid.numerator = juce::jlimit (1, 16, abcNumerator);
        grid.denominator = abcDenominator == 8 || abcDenominator == 2 ? abcDenominator : 4;
        grid.startPpq = 0;
        grid.barPpq = chordNotes.front().start * grid.bpm / 60.0;
    }
    else if (heardBpm > 20)
    {
        // A vocal sung to the project's click reads near its tempo, or double or half it.
        const auto ratio = heardBpm / grid.bpm;
        // Beyond 3% the parts drift by about a beat every eight bars.
        if (std::abs (ratio - 1) > 0.03 && std::abs (ratio - 2) > 0.06 && std::abs (ratio - 0.5) > 0.015)
            result.notice = "SheetSage2 heard about " + juce::String (juce::roundToInt (heardBpm)) + " BPM, but the project is at "
                          + juce::String (grid.bpm, 1).trimCharactersAtEnd ("0").trimCharactersAtEnd (".")
                          + " BPM. If the parts drift from the vocal, set the project tempo to "
                          + juce::String (juce::roundToInt (heardBpm)) + " and capture again.";
    }

    const auto unit = 4.0 / juce::jmax (1, grid.denominator); // one beat, in quarter notes
    const auto beats = juce::jmax (1, grid.numerator);
    const auto barLength = beats * unit;
    const auto toQuarters = [&] (double seconds) { return grid.startPpq + seconds * grid.bpm / 60.0; };
    const auto snap = [&] (double q) { return grid.barPpq + std::round ((q - grid.barPpq) / (unit / 2)) * (unit / 2); };

    // Group the chord notes into chords, merge repeats, and snap each change to the nearest half beat.
    std::vector<Chord> chords;
    for (size_t i = 0; i < chordNotes.size();)
    {
        const auto at = chordNotes[i].start;
        int lowest = 128;
        double end = at;
        std::vector<int> classes;
        for (; i < chordNotes.size() && chordNotes[i].start - at < 0.06; ++i)
        {
            lowest = juce::jmin (lowest, chordNotes[i].pitch);
            end = juce::jmax (end, chordNotes[i].end);
            if (std::find (classes.begin(), classes.end(), chordNotes[i].pitch % 12) == classes.end())
                classes.push_back (chordNotes[i].pitch % 12);
        }
        std::sort (classes.begin(), classes.end());
        const auto start = snap (toQuarters (at)), stop = toQuarters (end);
        if (! chords.empty() && chords.back().root == lowest % 12 && chords.back().classes == classes)
        {
            chords.back().end = juce::jmax (chords.back().end, stop);
            continue;
        }
        if (! chords.empty() && chords.back().start >= start - 1e-6)
            chords.pop_back(); // two changes snapped onto one spot: the later chord wins
        chords.push_back ({ start, stop, lowest % 12, classes, {} });
    }
    for (size_t i = 0; i < chords.size(); ++i)
        chords[i].end = i + 1 < chords.size() ? chords[i + 1].start : juce::jmax (chords[i].start + unit, snap (chords[i].end));

    double centre = 64.0;
    for (auto& chord : chords)
        chord.voicing = voice (chord.classes, centre);

    const auto chordAt = [&] (double q) -> const Chord*
    {
        for (const auto& chord : chords)
            if (q >= chord.start - 1e-6 && q < chord.end - 1e-6)
                return &chord;
        return nullptr;
    };

    const auto feel = feelFor (feelName, beats);
    const auto first = chords.front().start, last = chords.back().end;
    const auto firstBar = grid.barPpq + std::floor ((first - grid.barPpq) / barLength + 1e-6) * barLength;
    const auto bars = juce::jmax (1, (int) std::ceil ((last - firstBar) / barLength - 1e-6));
    juce::Random random (7); // the same small human variation every time
    const auto humanise = [&] (int velocity) { return velocity + random.nextInt (9) - 4; };

    Part drums { "Drums", drumChannel, 0, {} }, bass { "Bass", 2, 33, {} }, keys { "Keys", 3, 0, {} },
         pad { "Pad", 4, 48, {} }, lead { "Melody", 1, 0, {} };

    for (int bar = 0; bar < bars; ++bar)
    {
        const auto barStart = firstBar + bar * barLength;
        if (feel.crashEvery > 0 ? bar % feel.crashEvery == 0 : bar == 0)
            drums.add (barStart, .5, crashCymbal, humanise (100));
        for (const auto& hit : feel.kick)  drums.add (barStart + hit.at * unit, hit.length * unit, kickDrum, humanise (hit.velocity));
        for (const auto& hit : feel.snare) drums.add (barStart + hit.at * unit, hit.length * unit, feel.snareNote, humanise (hit.velocity));
        for (const auto& hit : feel.hat)   drums.add (barStart + hit.at * unit, hit.length * unit, closedHat, humanise (hit.velocity));

        for (const auto& hit : feel.bass)
        {
            const auto q = barStart + hit.at * unit;
            if (const auto* chord = chordAt (q))
            {
                auto pitch = bassPitch (chord->root) + (hit.fifth ? 7 : 0);
                if (pitch > 45)
                    pitch -= 12;
                bass.add (q, juce::jmin (hit.length * unit, chord->end - q), pitch, humanise (hit.velocity));
            }
        }

        if (feel.arpeggio)
        {
            for (int step = 0; step < beats * 2; ++step)
            {
                const auto q = barStart + step * unit / 2;
                if (const auto* chord = chordAt (q); chord != nullptr && ! chord->voicing.empty())
                {
                    const auto index = (size_t) juce::roundToInt ((q - chord->start) / (unit / 2)) % chord->voicing.size();
                    keys.add (q, juce::jmin (unit / 2, chord->end - q), chord->voicing[index], humanise (step % 2 == 0 ? 64 : 54));
                }
            }
        }
        else
        {
            for (const auto& hit : feel.keys)
            {
                const auto q = barStart + hit.at * unit;
                if (const auto* chord = chordAt (q))
                    for (auto note : chord->voicing)
                        keys.add (q, juce::jmin (hit.length * unit, chord->end - q), note, humanise (hit.velocity));
            }
        }
    }

    // A change that falls between the pattern's hits still gets its bass note and chord.
    const auto onPattern = [&] (const std::vector<Hit>& hits, double q)
    {
        const auto inBar = std::fmod (q - grid.barPpq, barLength);
        for (const auto& hit : hits)
            if (std::abs (hit.at * unit - (inBar < 0 ? inBar + barLength : inBar)) < 1e-3)
                return true;
        return false;
    };
    for (const auto& chord : chords)
    {
        const auto length = juce::jmin (unit / 2, chord.end - chord.start);
        if (! onPattern (feel.bass, chord.start))
            bass.add (chord.start, length, bassPitch (chord.root), humanise (90));
        if (! feel.arpeggio && ! onPattern (feel.keys, chord.start))
            for (auto note : chord.voicing)
                keys.add (chord.start, length, note, humanise (75));
        // The pad holds each chord over its root.
        pad.add (chord.start, chord.end - chord.start, 48 + ((chord.root - 48 % 12 + 12) % 12), humanise (feel.padVelocity));
        for (auto note : chord.voicing)
            pad.add (chord.start, chord.end - chord.start, note, humanise (feel.padVelocity));
    }

    // SheetSage2's melody, moved onto the same timeline but left as sung.
    for (const auto& note : melody)
        lead.add (toQuarters (note.start), toQuarters (note.end) - toQuarters (note.start), note.pitch, note.velocity);

    if (! out.createDirectory())
    {
        result.error = "Could not create " + out.getFullPathName();
        return result;
    }
    const auto save = [&] (const juce::String& name, std::vector<const Part*> parts)
    {
        parts.erase (std::remove_if (parts.begin(), parts.end(), [] (const Part* p) { return p->count == 0; }), parts.end());
        if (parts.empty())
            return;
        const auto file = out.getChildFile (name);
        if (writeFile (file, grid, parts))
            result.files.add (file);
        else
            result.error = "Could not save " + name + ".";
    };
    save ("band.mid", { &drums, &bass, &keys, &pad });
    save ("drums.mid", { &drums });
    save ("bass.mid", { &bass });
    save ("keys.mid", { &keys });
    save ("pad.mid", { &pad });
    save ("melody.mid", { &lead });
    return result;
}
