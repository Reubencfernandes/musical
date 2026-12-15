#include "Transcriber.h"
#include <juce_audio_basics/juce_audio_basics.h>
#include <juce_audio_formats/juce_audio_formats.h>
#include <cmath>

namespace
{
    /** Thrown to end a job with a message for the plugin window. */
    struct Failure { juce::String message; };

    // SheetSage2 reads 24 kHz mono; 22.05 kHz is the nearest rate the FLAC writer takes.
    constexpr double sendRate = 22050.0;

    /** Mono 16-bit PCM to a 22.05 kHz FLAC file in memory, low-passed first so nothing folds down. */
    juce::MemoryBlock encodeFlac (const std::vector<int16_t>& pcm, double rate)
    {
        const auto count = (int) pcm.size();
        juce::AudioBuffer<float> source (1, count);
        auto* samples = source.getWritePointer (0);
        for (int i = 0; i < count; ++i)
            samples[i] = (float) pcm[(size_t) i] / 32768.0f;

        if (rate > sendRate)
        {
            for (int pass = 0; pass < 2; ++pass)
            {
                juce::IIRFilter filter;
                filter.setCoefficients (juce::IIRCoefficients::makeLowPass (rate, sendRate * 0.45));
                filter.processSamples (samples, count);
            }
        }

        const auto ratio = rate / sendRate;
        const auto produced = juce::jmax (0, (int) std::floor ((double) count / ratio) - 4);
        juce::AudioBuffer<float> resampled (1, produced);
        juce::LagrangeInterpolator interpolator;
        interpolator.process (ratio, samples, resampled.getWritePointer (0), produced);

        juce::MemoryBlock block;
        {
            std::unique_ptr<juce::OutputStream> stream = std::make_unique<juce::MemoryOutputStream> (block, false);
            juce::FlacAudioFormat flac;
            auto writer = flac.createWriterFor (stream, juce::AudioFormatWriterOptions{}
                                                            .withSampleRate (sendRate)
                                                            .withNumChannels (1)
                                                            .withBitsPerSample (16));
            if (writer == nullptr)
                throw Failure { "The capture could not be encoded." };
            if (! writer->writeFromAudioSampleBuffer (resampled, 0, produced))
                throw Failure { "The capture could not be encoded." };
        } // the writer finishes the file and the stream trims the block here
        return block;
    }

    juce::String failure (int status, const juce::String& step, const juce::String& body)
    {
        if (status == 401 || status == 403 || status == 404)
            return "The Space refused the " + step + " (" + juce::String (status)
                 + "). Check the Space name, and add a Hugging Face token if it is private.";
        if (status == 0)
            return "Could not reach the Space for the " + step + ". Check your internet connection.";
        return ("The " + step + " failed (" + juce::String (status) + "). " + body.substring (0, 200)).trim();
    }

    juce::String nameOf (const juce::var& file)
    {
        auto name = file.getProperty ("orig_name", {}).toString();
        if (name.isEmpty())
            name = juce::URL::removeEscapeChars (file.getProperty ("path", {}).toString()
                                                     .fromLastOccurrenceOf ("/", false, false));
        return juce::File::createLegalFileName (name);
    }

    bool wanted (const juce::String& name)
    {
        return name.endsWithIgnoreCase (".mid") || name.endsWithIgnoreCase (".midi") || name == "score.pdf";
    }

    bool hasNotes (const juce::File& file)
    {
        juce::FileInputStream in (file);
        juce::MidiFile midi;
        if (! in.openedOk() || ! midi.readFrom (in))
            return false;
        for (int t = 0; t < midi.getNumTracks(); ++t)
            for (const auto* event : *midi.getTrack (t))
                if (event->message.isNoteOn())
                    return true;
        return false;
    }

    /** The full transcription first, then the melody and the chords, then any others. */
    int rank (const juce::File& file)
    {
        static const juce::StringArray order { "band", "drums", "bass", "keys", "pad", "melody",
                                               "transcription", "chords", "melody_vocal", "melody_instrumental" };
        const auto at = order.indexOf (file.getFileNameWithoutExtension());
        return at < 0 ? order.size() : at;
    }

    /** The MIDI worth offering, in order, once each: melody.mid is often the same file as melody_vocal.mid. */
    juce::Array<juce::File> offer (juce::Array<juce::File> files)
    {
        std::sort (files.begin(), files.end(), [] (const juce::File& a, const juce::File& b)
                   { return rank (a) != rank (b) ? rank (a) < rank (b) : a.getFileName() < b.getFileName(); });
        juce::Array<juce::MemoryBlock> kept;
        juce::Array<juce::File> offered;
        for (const auto& file : files)
        {
            juce::MemoryBlock bytes;
            if (! file.loadFileAsData (bytes) || ! hasNotes (file) || kept.contains (bytes))
                continue;
            kept.add (bytes);
            offered.add (file);
        }
        return offered;
    }
}

/** Marks the request Cancel should close for as long as it is open. */
struct Transcriber::Active
{
    Active (Transcriber& owner, juce::WebInputStream& stream) : owner (owner)
    {
        const juce::ScopedLock hold (owner.section);
        owner.active = &stream;
        if (owner.threadShouldExit())
            stream.cancel();
    }
    ~Active()
    {
        const juce::ScopedLock hold (owner.section);
        owner.active = nullptr;
    }
    Transcriber& owner;
};

Transcriber::Transcriber() : juce::Thread ("SheetSage2 transcription") {}

Transcriber::~Transcriber()
{
    cancel();
    stopThread (10000);
}

bool Transcriber::start (Request next)
{
    if (isThreadRunning())
        return false;
    request = std::move (next);
    {
        const juce::ScopedLock hold (section);
        results.clear();
        resultFolder = request.folder;
        statusText = "Encoding the capture";
    }
    startedAt = juce::Time::getMillisecondCounter();
    current = State::working;
    if (! startThread())
    {
        current = State::failed;
        setStatus ("The transcription could not start.");
        return false;
    }
    return true;
}

void Transcriber::cancel()
{
    signalThreadShouldExit();
    const juce::ScopedLock hold (section);
    if (active != nullptr)
        active->cancel();
}

juce::String Transcriber::status() const               { const juce::ScopedLock hold (section); return statusText; }
juce::Array<juce::File> Transcriber::files() const     { const juce::ScopedLock hold (section); return results; }
juce::File Transcriber::folder() const                 { const juce::ScopedLock hold (section); return resultFolder; }
void Transcriber::setStatus (const juce::String& text)  { const juce::ScopedLock hold (section); statusText = text; }

double Transcriber::secondsRunning() const
{
    return (juce::Time::getMillisecondCounter() - startedAt.load()) / 1000.0;
}

void Transcriber::restore (const juce::File& saved)
{
    if (isThreadRunning() || ! saved.isDirectory())
        return;
    // The arranged parts, or SheetSage2's own MIDI when there was nothing to arrange.
    juce::Array<juce::File> found;
    for (const auto& place : { saved, saved.getChildFile ("SheetSage2") })
    {
        for (const auto& entry : juce::RangedDirectoryIterator (place, false, "*.mid;*.midi"))
            found.add (entry.getFile());
        found = offer (found);
        if (! found.isEmpty())
            break;
    }
    if (found.isEmpty())
        return;
    const juce::ScopedLock hold (section);
    results = found;
    resultFolder = saved;
    current = State::done;
}

juce::String Transcriber::spaceUrl (const juce::String& space)
{
    auto id = space.trim();
    if (id.isEmpty())
        id = "Reubencf/Score-Studio-API";
    if (id.startsWithIgnoreCase ("http://") || id.startsWithIgnoreCase ("https://"))
    {
        while (id.endsWithChar ('/'))
            id = id.dropLastCharacters (1);
        return id;
    }
    const auto owner = id.upToFirstOccurrenceOf ("/", false, false);
    const auto name = id.fromFirstOccurrenceOf ("/", false, false);
    if (owner.isEmpty() || name.isEmpty() || name.containsChar ('/'))
        return {};
    return "https://" + (owner + "-" + name).toLowerCase().replaceCharacters ("_.", "--") + ".hf.space";
}

void Transcriber::run()
{
    try
    {
        work();
        if (threadShouldExit())
            throw Failure {};
        current = State::done;
    }
    catch (const Failure& failed)
    {
        if (threadShouldExit())
        {
            setStatus ("Cancelled.");
            current = State::idle;
        }
        else
        {
            setStatus (failed.message);
            current = State::failed;
        }
    }
}

void Transcriber::work()
{
    const auto base = spaceUrl (request.space);
    if (base.isEmpty())
        throw Failure { "Set the Space as owner/name, for example Reubencf/Score-Studio-API." };
    const auto auth = request.token.trim().isNotEmpty()
                        ? "Authorization: Bearer " + request.token.trim() + "\r\n"
                        : juce::String();
    const auto seconds = (double) request.samples.size() / request.rate;

    const auto flac = encodeFlac (request.samples, request.rate);
    request.samples = {};
    if (threadShouldExit())
        return;

    setStatus ("Uploading audio");
    const auto uploaded = juce::JSON::parse (fetch (juce::URL (base + "/gradio_api/upload")
                                                        .withDataToUpload ("files", "capture.flac", flac, "audio/flac"),
                                                    true, auth, "upload", 120000));
    const auto path = uploaded[0].toString();
    if (path.isEmpty())
        throw Failure { "The Space did not accept the upload." };

    setStatus ("Waiting for a GPU");
    auto meta = std::make_unique<juce::DynamicObject>();
    meta->setProperty ("_type", "gradio.FileData");
    auto audio = std::make_unique<juce::DynamicObject>();
    audio->setProperty ("path", path);
    audio->setProperty ("orig_name", "capture.flac");
    audio->setProperty ("size", (juce::int64) flac.getSize());
    audio->setProperty ("mime_type", "audio/flac");
    audio->setProperty ("meta", juce::var (meta.release()));
    const auto duration = juce::jlimit (5, 600, (int) std::ceil (seconds));
    // Inputs of /transcribe: audio, start, duration, melody only, render the piano preview.
    // Melody and chords both, since the band follows the chords.
    juce::Array<juce::var> data { juce::var (audio.release()), 0, duration, false, false };
    auto body = std::make_unique<juce::DynamicObject>();
    body->setProperty ("data", data);
    const auto queued = juce::JSON::parse (fetch (juce::URL (base + "/gradio_api/call/transcribe")
                                                      .withPOSTData (juce::JSON::toString (juce::var (body.release()), true)),
                                                  true, auth + "Content-Type: application/json\r\n", "request", 60000));
    const auto eventId = queued.getProperty ("event_id", {}).toString();
    if (eventId.isEmpty())
        throw Failure { "The Space did not queue the transcription." };

    const auto outputs = listen (juce::URL (base + "/gradio_api/call/transcribe/" + eventId), auth);
    if (threadShouldExit())
        return;

    // Outputs: status, pages, PDF, piano preview, downloads, ABC.
    setStatus ("Downloading what SheetSage2 heard");
    const auto folder = request.folder.getChildFile ("SheetSage2");
    if (! folder.createDirectory())
        throw Failure { "Could not create " + folder.getFullPathName() };

    juce::Array<juce::File> saved;
    juce::StringArray seen;
    if (auto* list = outputs[4].getArray())
    {
        for (const auto& file : *list)
        {
            const auto name = nameOf (file);
            if (! wanted (name) || seen.contains (name))
                continue;
            seen.add (name);
            const auto target = download (file, base, auth, folder);
            if (target.hasFileExtension ("mid;midi"))
                saved.add (target);
        }
    }
    const auto abc = outputs[5].toString();
    if (abc.isNotEmpty())
        folder.getChildFile ("score.abc").replaceWithText (abc);
    if (offer (saved).isEmpty())
        throw Failure { "SheetSage2 found no notes in this capture. Try a longer or clearer part." };

    // Kept with the transcription, so another feel can be written later without the network.
    auto capture = std::make_unique<juce::DynamicObject>();
    capture->setProperty ("grid", request.grid.toVar());
    folder.getChildFile ("capture.json").replaceWithText (juce::JSON::toString (juce::var (capture.release())));

    setStatus ("Arranging the band");
    arrange (request.folder, request.grid, request.feel);
}

void Transcriber::arrange (const juce::File& folder, const Grid& grid, const juce::String& feel)
{
    const auto source = folder.getChildFile ("SheetSage2");
    const auto arranged = Arranger::write (source, folder, grid, feel);
    auto files = arranged.files;
    auto text = arranged.error.isNotEmpty() ? arranged.error : arranged.notice;
    if (files.isEmpty())
    {
        // Nothing to arrange from: offer SheetSage2's own MIDI instead.
        for (const auto& entry : juce::RangedDirectoryIterator (source, false, "*.mid;*.midi"))
            files.add (entry.getFile());
        files = offer (files);
    }
    if (files.isEmpty())
        throw Failure { text.isNotEmpty() ? text : juce::String ("SheetSage2 found no notes in this capture.") };
    const juce::ScopedLock hold (section);
    results = files;
    statusText = text;
}

void Transcriber::rearrange (const juce::String& feel)
{
    if (isThreadRunning())
        return;
    const auto folder = this->folder();
    const auto capture = juce::JSON::parse (folder.getChildFile ("SheetSage2").getChildFile ("capture.json"));
    if (! folder.isDirectory() || ! capture.isObject())
        return;
    try
    {
        arrange (folder, Grid::fromVar (capture.getProperty ("grid", {})), feel);
        current = State::done;
    }
    catch (const Failure& failed)
    {
        setStatus (failed.message);
        current = State::failed;
    }
}

juce::String Transcriber::fetch (const juce::URL& url, bool post, const juce::String& headers,
                                 const juce::String& step, int timeoutMs)
{
    juce::WebInputStream stream (url, post);
    stream.withExtraHeaders (headers).withConnectionTimeout (timeoutMs);
    const Active guard (*this, stream);
    stream.connect (nullptr);
    if (threadShouldExit())
        throw Failure {};
    const auto status = stream.getStatusCode();
    const auto text = stream.readEntireStreamAsString();
    if (status != 200)
        throw Failure { failure (status, step, text) };
    return text;
}

/** Reads the job's server-sent events until it completes, and returns its outputs. */
juce::var Transcriber::listen (const juce::URL& url, const juce::String& headers)
{
    juce::WebInputStream stream (url, false);
    // A transcription can sit in the ZeroGPU queue for a while; Cancel closes the stream sooner.
    stream.withExtraHeaders (headers).withConnectionTimeout (15 * 60 * 1000);
    const Active guard (*this, stream);
    stream.connect (nullptr);
    if (threadShouldExit())
        throw Failure {};
    if (const auto status = stream.getStatusCode(); status != 200)
        throw Failure { failure (status, "result stream", stream.readEntireStreamAsString()) };

    juce::var last;
    juce::String event = "message", data;
    const auto handle = [&] () -> bool
    {
        const auto parsed = juce::JSON::parse (data);
        if (event == "generating")
        {
            last = parsed;
            const auto text = parsed[0].toString().trimCharactersAtEnd (juce::String::fromUTF8 ("\xe2\x80\xa6")).trim();
            if (text.isNotEmpty())
                setStatus (text);
        }
        else if (event == "complete")
        {
            if (parsed.isArray())
                last = parsed;
            return true;
        }
        else if (event == "error")
        {
            const auto message = parsed.isString() ? parsed.toString() : juce::String();
            // A detail-less error before any progress usually means ZeroGPU turned the request away.
            throw Failure { message.isNotEmpty() && message != "null"
                                ? message
                                : ! last.isVoid()
                                      ? juce::String ("SheetSage2 could not transcribe this capture. Try a shorter part.")
                                      : juce::String ("The Space turned the request away without saying why, usually because the "
                                                      "anonymous ZeroGPU quota is used up. Add your Hugging Face token below "
                                                      "to use your own quota, or try again later.") };
        }
        return false;
    };

    while (! threadShouldExit())
    {
        if (stream.isExhausted())
            break;
        const auto line = stream.readNextLine();
        if (line.isEmpty())
        {
            if (data.isNotEmpty() && handle())
                return last;
            event = "message";
            data.clear();
        }
        else if (line.startsWith ("event:"))
            event = line.substring (6).trim();
        else if (line.startsWith ("data:"))
            data << (data.isEmpty() ? "" : "\n") << line.substring (5).trimStart();
    }
    if (threadShouldExit())
        throw Failure {};
    if (data.isNotEmpty() && handle())
        return last;
    if (last.isArray())
        return last;
    throw Failure { "The Space closed the connection before finishing." };
}

juce::File Transcriber::download (const juce::var& file, const juce::String& base,
                                  const juce::String& headers, const juce::File& folder)
{
    auto address = file.getProperty ("url", {}).toString();
    if (address.isEmpty())
        address = base + "/gradio_api/file=" + file.getProperty ("path", {}).toString();
    const auto name = nameOf (file);

    juce::WebInputStream stream (juce::URL (address), false);
    stream.withExtraHeaders (headers).withConnectionTimeout (60000);
    const Active guard (*this, stream);
    stream.connect (nullptr);
    if (threadShouldExit())
        throw Failure {};
    if (const auto status = stream.getStatusCode(); status != 200)
        throw Failure { "Could not download " + name + " (" + juce::String (status) + ")." };

    const auto target = folder.getChildFile (name);
    juce::TemporaryFile temporary (target);
    {
        juce::FileOutputStream out (temporary.getFile());
        if (! out.openedOk() || out.writeFromInputStream (stream, -1) < 0 || ! out.getStatus().wasOk())
            throw Failure { "Could not save " + name + "." };
    }
    if (threadShouldExit())
        throw Failure {};
    if (! temporary.overwriteTargetFileWithTemporary())
        throw Failure { "Could not save " + name + "." };
    return target;
}
