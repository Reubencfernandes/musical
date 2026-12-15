#pragma once
#include <juce_audio_processors/juce_audio_processors.h>
#include <juce_data_structures/juce_data_structures.h>
#include "Transcriber.h"

/** Where the Space and the Hugging Face token are kept: this computer's settings, never the DAW project. */
struct Settings
{
    Settings()
    {
        juce::PropertiesFile::Options options;
        options.applicationName = "Score Capture";
        options.folderName = "Score Capture";
        options.filenameSuffix = ".settings";
        options.osxLibrarySubFolder = "Application Support";
        file = std::make_unique<juce::PropertiesFile> (options);
    }
    std::unique_ptr<juce::PropertiesFile> file;
};

/**
 * An effect that passes audio through untouched. While Capture is on and the
 * DAW is playing, it keeps a mono copy (up to five minutes) and notes where on
 * the project's timeline it began. When playback stops it sends the copy to
 * SheetSage2 and arranges a band from what it heard, on the project's grid.
 */
class CaptureProcessor final : public juce::AudioProcessor, private juce::Timer
{
public:
    static constexpr double maxSeconds = 300.0, minSeconds = 5.0;

    CaptureProcessor();
    ~CaptureProcessor() override;

    void prepareToPlay (double sampleRate, int samplesPerBlock) override;
    void releaseResources() override {}
    bool isBusesLayoutSupported (const BusesLayout&) const override;
    void processBlock (juce::AudioBuffer<float>&, juce::MidiBuffer&) override;
    using AudioProcessor::processBlock;

    juce::AudioProcessorEditor* createEditor() override;
    bool hasEditor() const override                          { return true; }
    const juce::String getName() const override              { return JucePlugin_Name; }
    bool acceptsMidi() const override                        { return false; }
    bool producesMidi() const override                       { return false; }
    bool isMidiEffect() const override                       { return false; }
    double getTailLengthSeconds() const override             { return 0.0; }
    int getNumPrograms() override                            { return 1; }
    int getCurrentProgram() override                         { return 0; }
    void setCurrentProgram (int) override                    {}
    const juce::String getProgramName (int) override         { return {}; }
    void changeProgramName (int, const juce::String&) override {}
    void getStateInformation (juce::MemoryBlock&) override;
    void setStateInformation (const void*, int) override;

    // Message thread only.
    void startCapture();
    void finishCapture();
    void discardCapture();
    bool isCapturing() const noexcept           { return capturing.load(); }
    bool isWaitingForPlayback() const noexcept  { return capturing.load() && ! rolling.load(); }
    double capturedSeconds() const noexcept     { return (double) written.load() / captureRate; }
    const juce::String& notice() const noexcept { return message; }
    Transcriber& transcriber() noexcept         { return job; }
    juce::PropertiesFile& settings() noexcept   { return *shared->file; }

    juce::String feel = "Pop";

private:
    void timerCallback() override;
    Grid capturedGrid() const;

    juce::SpinLock lock; // the audio thread only ever tries it
    std::vector<int16_t> samples;
    std::atomic<juce::int64> written { 0 };
    std::atomic<bool> capturing { false }, full { false }, rolling { false }, dropped { false };
    std::atomic<double> hostRate { 44100.0 };
    double captureRate = 44100.0;
    // The project's timeline at the first captured sample, written by the audio thread.
    std::atomic<bool> gridKnown { false };
    std::atomic<double> gridBpm { 120.0 }, gridPpq { 0.0 }, gridBar { 0.0 };
    std::atomic<int> gridNumerator { 4 }, gridDenominator { 4 };
    double expectedPpq = -1.0; // audio thread only: where the next block should start

    juce::String message;
    juce::SharedResourcePointer<Settings> shared;
    Transcriber job;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (CaptureProcessor)
};
