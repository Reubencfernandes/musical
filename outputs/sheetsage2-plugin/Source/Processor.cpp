#include "Processor.h"
#include "Editor.h"
#include <cmath>

CaptureProcessor::CaptureProcessor()
    : AudioProcessor (BusesProperties()
                          .withInput ("Input", juce::AudioChannelSet::stereo(), true)
                          .withOutput ("Output", juce::AudioChannelSet::stereo(), true))
{
    startTimerHz (4);
}

CaptureProcessor::~CaptureProcessor()
{
    stopTimer();
    capturing = false;
}

bool CaptureProcessor::isBusesLayoutSupported (const BusesLayout& layouts) const
{
    const auto out = layouts.getMainOutputChannelSet();
    if (out != juce::AudioChannelSet::mono() && out != juce::AudioChannelSet::stereo())
        return false;
    return layouts.getMainInputChannelSet() == out;
}

void CaptureProcessor::prepareToPlay (double sampleRate, int)
{
    hostRate = sampleRate;
    // A capture cannot change rate halfway; the timer tells the window.
    if (capturing.load() && sampleRate != captureRate)
    {
        capturing = false;
        dropped = true;
    }
}

void CaptureProcessor::processBlock (juce::AudioBuffer<float>& buffer, juce::MidiBuffer&)
{
    juce::ScopedNoDenormals noDenormals;
    const auto inputs = getTotalNumInputChannels(), count = buffer.getNumSamples();
    for (auto channel = inputs; channel < getTotalNumOutputChannels(); ++channel)
        buffer.clear (channel, 0, count);

    if (! capturing.load (std::memory_order_acquire) || inputs == 0)
        return;

    // Keep only what plays: a DAW that reports its transport is recorded while it runs,
    // and stopping it (or jumping elsewhere in the song) ends the capture.
    juce::Optional<juce::AudioPlayHead::PositionInfo> position;
    if (auto* head = getPlayHead())
        position = head->getPosition();
    const bool playing = position.hasValue() ? position->getIsPlaying() : true;
    rolling = playing;
    if (! playing)
    {
        if (written.load() > 0)
        {
            capturing = false;
            full = true;
        }
        return;
    }

    const juce::SpinLock::ScopedTryLockType hold (lock);
    if (! hold.isLocked() || ! capturing.load())
        return;

    const auto at = written.load();
    if (position.hasValue())
    {
        const auto ppq = position->getPpqPosition();
        const auto bpm = position->getBpm();
        if (at == 0)
        {
            if (ppq.hasValue() && bpm.hasValue() && *bpm > 0)
            {
                const auto signature = position->getTimeSignature().orFallback (juce::AudioPlayHead::TimeSignature{});
                gridPpq = *ppq;
                gridBpm = *bpm;
                gridBar = position->getPpqPositionOfLastBarStart().orFallback (*ppq);
                gridNumerator = signature.numerator;
                gridDenominator = signature.denominator;
                gridKnown = true;
            }
        }
        else if (ppq.hasValue() && expectedPpq >= 0.0 && std::abs (*ppq - expectedPpq) > 0.25)
        {
            capturing = false; // a loop or a jump: the capture would no longer match the timeline
            full = true;
            return;
        }
        expectedPpq = ppq.hasValue() && bpm.hasValue() ? *ppq + (double) count / captureRate * *bpm / 60.0 : -1.0;
    }
    const auto room = (juce::int64) samples.size() - at;
    const auto take = (int) juce::jmin<juce::int64> (room, count);
    const auto scale = 32767.0f / (float) inputs;
    for (int i = 0; i < take; ++i)
    {
        float sum = 0.0f;
        for (int channel = 0; channel < inputs; ++channel)
            sum += buffer.getReadPointer (channel)[i];
        samples[(size_t) (at + i)] = (int16_t) juce::jlimit (-32767, 32767, juce::roundToInt (sum * scale));
    }
    written = at + take;
    if (take < count || at + take >= (juce::int64) samples.size())
    {
        capturing = false;
        full = true;
    }
}

void CaptureProcessor::startCapture()
{
    if (capturing.load() || job.isWorking())
        return;
    message.clear();
    captureRate = hostRate.load();
    // Allocated here, never on the audio thread: five minutes of 16-bit mono.
    std::vector<int16_t> fresh ((size_t) (maxSeconds * captureRate));
    {
        const juce::SpinLock::ScopedLockType hold (lock);
        samples.swap (fresh);
        written = 0;
        full = false;
        rolling = false;
        gridKnown = false;
        expectedPpq = -1.0;
    }
    capturing = true;
}

void CaptureProcessor::finishCapture()
{
    capturing = false;
    std::vector<int16_t> taken;
    {
        const juce::SpinLock::ScopedLockType hold (lock);
        samples.swap (taken);
        taken.resize ((size_t) written.load());
        written = 0;
        full = false;
    }
    if ((double) taken.size() < minSeconds * captureRate)
    {
        message = "Capture at least five seconds of music, then press Stop.";
        return;
    }
    message.clear();

    const auto folder = juce::File::getSpecialLocation (juce::File::userDocumentsDirectory)
                            .getChildFile ("Score Capture")
                            .getChildFile (juce::Time::getCurrentTime().formatted ("%Y-%m-%d %H-%M-%S"));
    Transcriber::Request request;
    request.samples = std::move (taken);
    request.rate = captureRate;
    request.space = settings().getValue ("space", "Reubencf/Score-Studio-API");
    request.token = settings().getValue ("token");
    request.grid = capturedGrid();
    request.feel = feel;
    request.folder = folder;
    if (! job.start (std::move (request)))
        message = "A transcription is still running.";
}

void CaptureProcessor::discardCapture()
{
    capturing = false;
    std::vector<int16_t> old;
    {
        const juce::SpinLock::ScopedLockType hold (lock);
        samples.swap (old);
        written = 0;
        full = false;
    }
    message.clear();
}

Grid CaptureProcessor::capturedGrid() const
{
    Grid grid;
    if (! gridKnown.load())
        return grid; // no timeline from the host: the arranger uses the tempo SheetSage2 heard
    grid.fromHost = true;
    grid.bpm = gridBpm.load();
    grid.startPpq = gridPpq.load();
    grid.barPpq = gridBar.load();
    grid.numerator = juce::jlimit (1, 32, gridNumerator.load());
    grid.denominator = juce::jlimit (1, 32, gridDenominator.load());
    return grid;
}

void CaptureProcessor::timerCallback()
{
    if (full.exchange (false))
        finishCapture();
    if (dropped.exchange (false))
    {
        discardCapture();
        message = "The sample rate changed, so the capture stopped. Press Capture again.";
    }
}

juce::AudioProcessorEditor* CaptureProcessor::createEditor()
{
    return new CaptureEditor (*this);
}

// The project remembers the options and the last folder of MIDI, never the token.
void CaptureProcessor::getStateInformation (juce::MemoryBlock& destination)
{
    juce::ValueTree state ("ScoreCapture");
    state.setProperty ("feel", feel, nullptr);
    state.setProperty ("folder", job.folder().getFullPathName(), nullptr);
    if (auto xml = state.createXml())
        copyXmlToBinary (*xml, destination);
}

void CaptureProcessor::setStateInformation (const void* data, int size)
{
    if (auto xml = getXmlFromBinary (data, size))
    {
        const auto state = juce::ValueTree::fromXml (*xml);
        if (! state.hasType ("ScoreCapture"))
            return;
        if (const auto saved = state.getProperty ("feel").toString(); Arranger::feels().contains (saved))
            feel = saved;
        const auto folder = state.getProperty ("folder").toString();
        if (juce::File::isAbsolutePath (folder))
            job.restore (juce::File (folder));
    }
}

juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter()
{
    return new CaptureProcessor();
}
