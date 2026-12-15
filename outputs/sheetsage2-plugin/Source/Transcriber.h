#pragma once
#include <juce_core/juce_core.h>
#include <atomic>
#include <vector>
#include "Arranger.h"

/**
 * Sends a captured clip to a SheetSage2 Gradio Space (the same /transcribe
 * endpoint the YouTube to Score extension uses) on a background thread, saves
 * what it returns into <folder>/SheetSage2, and arranges drums, bass, keys and
 * a pad from it into <folder>.
 *
 * Every member is safe to call from the message thread while a job runs.
 */
class Transcriber final : private juce::Thread
{
public:
    enum class State { idle, working, done, failed };

    struct Request
    {
        std::vector<int16_t> samples; // mono, 16-bit
        double rate = 44100.0;
        juce::String space, token;
        Grid grid;
        juce::String feel = "Pop";
        juce::File folder;
    };

    Transcriber();
    ~Transcriber() override;

    /** Starts a job; false while one is still running. */
    bool start (Request);
    void cancel();

    State state() const noexcept           { return current.load(); }
    bool isWorking() const noexcept        { return current.load() == State::working; }
    juce::String status() const;
    juce::Array<juce::File> files() const;
    juce::File folder() const;
    double secondsRunning() const;

    /** Shows the MIDI already in a folder, after the project is reopened. */
    void restore (const juce::File& folder);

    /** Writes the parts again in another feel from the last transcription, without the network. */
    void rearrange (const juce::String& feel);

    /** "owner/name" or a full https://….hf.space URL, as the extension accepts it. */
    static juce::String spaceUrl (const juce::String& space);

private:
    void run() override;
    void work();
    void setStatus (const juce::String&);
    void arrange (const juce::File& folder, const Grid&, const juce::String& feel);

    juce::String fetch (const juce::URL&, bool post, const juce::String& headers, const juce::String& step, int timeoutMs);
    juce::var listen (const juce::URL&, const juce::String& headers);
    juce::File download (const juce::var& file, const juce::String& base, const juce::String& headers, const juce::File& folder);

    struct Active; // the request Cancel closes

    mutable juce::CriticalSection section;
    juce::String statusText;
    juce::Array<juce::File> results;
    juce::File resultFolder;
    juce::WebInputStream* active = nullptr;
    std::atomic<State> current { State::idle };
    std::atomic<juce::uint32> startedAt { 0 };
    Request request;

    JUCE_DECLARE_NON_COPYABLE (Transcriber)
};
