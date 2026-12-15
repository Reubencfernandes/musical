// Checks the plugin's parts without a DAW.
//   ScoreCaptureCheck <audio file> [seconds] [feel]
//       Sends the file's first `seconds` (default 20) to SheetSage2 and arranges a band from it.
//       Uses HF_TOKEN from the environment when set.
//   ScoreCaptureCheck --arrange <folder> [feel] [bpm startPpq]
//       Arranges again from <folder>/SheetSage2, with no network. With bpm and startPpq it acts
//       as if a DAW at that tempo began the capture at that position (quarter notes).
#include <juce_audio_formats/juce_audio_formats.h>
#include <iostream>
#include "../Source/Transcriber.h"

namespace
{
    void describe (const juce::Array<juce::File>& files)
    {
        for (const auto& file : files)
        {
            juce::FileInputStream in (file);
            juce::MidiFile midi;
            int notes = 0;
            double first = -1, last = 0;
            if (in.openedOk() && midi.readFrom (in))
                for (int t = 0; t < midi.getNumTracks(); ++t)
                    for (const auto* event : *midi.getTrack (t))
                        if (event->message.isNoteOn())
                        {
                            ++notes;
                            const auto q = event->message.getTimeStamp() / midi.getTimeFormat();
                            first = first < 0 ? q : juce::jmin (first, q);
                            last = juce::jmax (last, q);
                        }
            std::cout << "  " << file.getFileName() << ": " << notes << " notes, beats "
                      << juce::String (first, 2) << " to " << juce::String (last, 2) << "\n";
        }
    }
}

int main (int argc, char* argv[])
{
    if (argc < 2)
    {
        std::cout << "Usage: ScoreCaptureCheck <audio file> [seconds] [feel]\n"
                     "       ScoreCaptureCheck --arrange <folder> [feel] [bpm startPpq]\n";
        return 2;
    }
    const auto cwd = juce::File::getCurrentWorkingDirectory();

    if (juce::String (argv[1]) == "--arrange")
    {
        if (argc < 3)
            return 2;
        const auto folder = cwd.getChildFile (argv[2]);
        const juce::String feel = argc > 3 ? argv[3] : "Pop";
        Grid grid;
        if (argc > 5)
        {
            grid.fromHost = true;
            grid.bpm = juce::String (argv[4]).getDoubleValue();
            grid.startPpq = juce::String (argv[5]).getDoubleValue();
            grid.barPpq = std::floor (grid.startPpq / 4.0) * 4.0;
        }
        const auto result = Arranger::write (folder.getChildFile ("SheetSage2"), folder, grid, feel);
        std::cout << feel << (result.error.isNotEmpty() ? " ERROR: " + result.error : juce::String())
                  << (result.notice.isNotEmpty() ? " NOTICE: " + result.notice : juce::String()) << "\n";
        describe (result.files);
        return result.files.isEmpty() ? 1 : 0;
    }

    const auto input = cwd.getChildFile (argv[1]);
    const auto seconds = argc > 2 ? juce::String (argv[2]).getDoubleValue() : 20.0;

    juce::AudioFormatManager formats;
    formats.registerBasicFormats();
    std::unique_ptr<juce::AudioFormatReader> reader (formats.createReaderFor (input));
    if (reader == nullptr)
    {
        std::cout << "Cannot read " << input.getFullPathName() << "\n";
        return 1;
    }
    const auto count = (int) juce::jmin<juce::int64> (reader->lengthInSamples, (juce::int64) (seconds * reader->sampleRate));
    juce::AudioBuffer<float> audio ((int) reader->numChannels, count);
    reader->read (&audio, 0, count, 0, true, true);

    // The same downmix the processor does.
    Transcriber::Request request;
    request.rate = reader->sampleRate;
    request.samples.resize ((size_t) count);
    for (int i = 0; i < count; ++i)
    {
        float sum = 0.0f;
        for (int c = 0; c < audio.getNumChannels(); ++c)
            sum += audio.getSample (c, i);
        request.samples[(size_t) i] = (int16_t) juce::jlimit (-32767, 32767, juce::roundToInt (sum / (float) audio.getNumChannels() * 32767.0f));
    }
    request.space = "Reubencf/Score-Studio-API";
    request.token = juce::SystemStats::getEnvironmentVariable ("HF_TOKEN", {});
    request.feel = argc > 3 ? juce::String (argv[3]) : juce::String ("Pop");
    request.folder = juce::File::getSpecialLocation (juce::File::tempDirectory).getChildFile ("score-capture-check")
                         .getChildFile (juce::Time::getCurrentTime().formatted ("%H-%M-%S"));

    std::cout << "Sending " << count / reader->sampleRate << " s of " << input.getFileName() << " to "
              << Transcriber::spaceUrl (request.space) << "\n";
    Transcriber job;
    if (! job.start (std::move (request)))
        return 1;
    juce::String last;
    while (job.isWorking())
    {
        if (const auto now = job.status(); now != last)
        {
            std::cout << "[" << juce::String (job.secondsRunning(), 0) << " s] " << now << "\n";
            last = now;
        }
        juce::Thread::sleep (250);
    }
    std::cout << (job.state() == Transcriber::State::done ? "DONE: " : "FAILED: ") << job.status() << "\n";
    describe (job.files());
    return job.state() == Transcriber::State::done ? 0 : 1;
}
