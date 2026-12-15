#include "Editor.h"

namespace colours
{
    const juce::Colour background { 0xff15161a }, panel { 0xff202228 }, line { 0xff2e3138 },
                       text { 0xffeceef2 }, muted { 0xff9aa0ab }, accent { 0xffe0a43a }, live { 0xffe2574c };
}

namespace
{
    juce::String clock (double seconds)
    {
        const auto whole = juce::jmax (0, (int) seconds);
        return juce::String (whole / 60) + ":" + juce::String (whole % 60).paddedLeft ('0', 2);
    }

    /** What each SheetSage2 file holds, in plain words. */
    juce::String describe (const juce::File& file)
    {
        const auto name = file.getFileNameWithoutExtension();
        if (name == "band")                return "Full band (all four parts)";
        if (name == "drums")               return "Drums";
        if (name == "bass")                return "Bass";
        if (name == "keys")                return "Keys";
        if (name == "pad")                 return "Pad";
        if (name == "melody")              return file.getParentDirectory().getFileName() == "SheetSage2"
                                                      ? "Melody" : "Melody (from your clip)";
        if (name == "transcription")       return "Melody + chords";
        if (name == "chords")              return "Chords";
        if (name == "melody_vocal")        return "Vocal melody";
        if (name == "melody_instrumental") return "Instrumental melody";
        return name;
    }

    void style (juce::Label& label, float size, juce::Colour colour, bool bold = false)
    {
        label.setFont (juce::Font (juce::FontOptions (size, bold ? juce::Font::bold : juce::Font::plain)));
        label.setColour (juce::Label::textColourId, colour);
        label.setJustificationType (juce::Justification::centredLeft);
        label.setInterceptsMouseClicks (false, false);
    }
}

FileChip::FileChip (juce::File f) : file (std::move (f))
{
    setMouseCursor (juce::MouseCursor::DraggingHandCursor);
    setTooltip ("Drag into your piano roll or playlist. Double-click to show the file.");
}

void FileChip::paint (juce::Graphics& g)
{
    const auto area = getLocalBounds().toFloat().reduced (0.5f);
    g.setColour (isMouseOver() ? colours::line : colours::panel);
    g.fillRoundedRectangle (area, 6.0f);
    g.setColour (colours::line);
    g.drawRoundedRectangle (area, 6.0f, 1.0f);

    auto row = getLocalBounds().reduced (12, 0);
    // A small grip of dots says "drag me".
    g.setColour (colours::muted);
    for (int x = 0; x < 2; ++x)
        for (int y = 0; y < 3; ++y)
            g.fillEllipse ((float) row.getX() + (float) x * 5.0f, (float) getHeight() / 2.0f - 6.0f + (float) y * 5.0f, 2.5f, 2.5f);
    row.removeFromLeft (18);

    g.setFont (juce::FontOptions (14.0f, juce::Font::bold));
    g.setColour (colours::text);
    g.drawText (describe (file), row.removeFromLeft (row.getWidth() - 170), juce::Justification::centredLeft, true);
    g.setFont (juce::FontOptions (12.0f));
    g.setColour (colours::muted);
    g.drawText (file.getFileName(), row, juce::Justification::centredRight, true);
}

void FileChip::mouseDrag (const juce::MouseEvent& event)
{
    if (dragging || event.getDistanceFromDragStart() < 4 || ! file.existsAsFile())
        return;
    dragging = true;
    juce::Component::SafePointer<FileChip> self (this);
    juce::DragAndDropContainer::performExternalDragDropOfFiles ({ file.getFullPathName() }, false, this,
                                                               [self] { if (self != nullptr) self->dragging = false; });
}

void FileChip::mouseDoubleClick (const juce::MouseEvent&)
{
    file.revealToUser();
}

CaptureEditor::CaptureEditor (CaptureProcessor& p) : AudioProcessorEditor (p), processor (p)
{
    title.setText ("Score Capture", juce::dontSendNotification);
    style (title, 22.0f, colours::text, true);
    subtitle.setText ("Play a vocal or any part; get drums, bass, keys and pad that follow it, as MIDI.", juce::dontSendNotification);
    style (subtitle, 13.0f, colours::muted);
    style (status, 14.0f, colours::text);
    status.setJustificationType (juce::Justification::topLeft);
    status.setMinimumHorizontalScale (1.0f);
    filesLabel.setText ("MIDI", juce::dontSendNotification);
    style (filesLabel, 12.0f, colours::muted, true);
    spaceLabel.setText ("Space", juce::dontSendNotification);
    style (spaceLabel, 12.0f, colours::muted, true);
    tokenLabel.setText ("HF token", juce::dontSendNotification);
    style (tokenLabel, 12.0f, colours::muted, true);
    credit.setText ("Transcription by SheetSage2 (m-a-p/SheetSage2), weights CC BY-NC 4.0. "
                    "Free for non-commercial use.", juce::dontSendNotification);
    style (credit, 11.0f, colours::muted);
    credit.setJustificationType (juce::Justification::centredLeft);

    for (auto* button : { &capture, &secondary, &openFolder })
    {
        button->setColour (juce::TextButton::buttonColourId, colours::panel);
        button->setColour (juce::TextButton::textColourOffId, colours::text);
        button->setColour (juce::ComboBox::outlineColourId, colours::line);
    }
    capture.setColour (juce::TextButton::buttonColourId, colours::accent);
    capture.setColour (juce::TextButton::textColourOffId, juce::Colours::black);

    capture.onClick = [this]
    {
        if (processor.isCapturing())
            processor.finishCapture();
        else
            processor.startCapture();
        refresh();
    };
    secondary.onClick = [this]
    {
        if (processor.isCapturing())
            processor.discardCapture();
        else
            processor.transcriber().cancel();
        refresh();
    };
    openFolder.setButtonText ("Open folder");
    openFolder.onClick = [this]
    {
        const auto folder = processor.transcriber().folder();
        if (folder.isDirectory())
            folder.startAsProcess();
    };

    feel.addItemList (Arranger::feels(), 1);
    feel.setText (processor.feel, juce::dontSendNotification);
    feel.setColour (juce::ComboBox::backgroundColourId, colours::panel);
    feel.setColour (juce::ComboBox::outlineColourId, colours::line);
    feel.setColour (juce::ComboBox::textColourId, colours::text);
    feel.setColour (juce::ComboBox::arrowColourId, colours::muted);
    feel.setTooltip ("How the band plays. Changing it rewrites the parts at once, without transcribing again.");
    feel.onChange = [this]
    {
        processor.feel = feel.getText();
        auto& job = processor.transcriber();
        if (job.state() == Transcriber::State::done)
            job.rearrange (processor.feel);
        refresh();
    };

    for (auto* editor : { &space, &token })
    {
        editor->setColour (juce::TextEditor::backgroundColourId, colours::panel);
        editor->setColour (juce::TextEditor::outlineColourId, colours::line);
        editor->setColour (juce::TextEditor::focusedOutlineColourId, colours::accent);
        editor->setColour (juce::TextEditor::textColourId, colours::text);
        editor->setFont (juce::FontOptions (13.0f));
        editor->setIndents (8, 6);
    }
    auto& settings = processor.settings();
    space.setText (settings.getValue ("space", "Reubencf/Score-Studio-API"), false);
    space.setTextToShowWhenEmpty ("Reubencf/Score-Studio-API", colours::muted);
    space.onTextChange = [this] { processor.settings().setValue ("space", space.getText().trim()); };
    token.setPasswordCharacter (juce::juce_wchar (0x2022));
    token.setText (settings.getValue ("token"), false);
    token.setTextToShowWhenEmpty ("Optional: uses your own ZeroGPU quota", colours::muted);
    token.setTooltip ("A read token from huggingface.co/settings/tokens. Kept in this computer's settings, never in your project.");
    token.onTextChange = [this] { processor.settings().setValue ("token", token.getText().trim()); };

    for (auto* c : std::initializer_list<juce::Component*> { &title, &subtitle, &capture, &secondary, &feel, &status, &filesLabel,
                                                             &openFolder, &spaceLabel, &space, &tokenLabel, &token, &credit })
        addAndMakeVisible (c);

    setSize (500, 620);
    refresh();
    startTimerHz (8);
}

CaptureEditor::~CaptureEditor()
{
    stopTimer();
    processor.settings().saveIfNeeded();
}

void CaptureEditor::paint (juce::Graphics& g)
{
    g.fillAll (colours::background);
    if (processor.isCapturing() && ! processor.isWaitingForPlayback())
    {
        // A blinking dot while recording.
        if ((juce::Time::getMillisecondCounter() / 500) % 2 == 0)
        {
            g.setColour (colours::live);
            g.fillEllipse (capture.getBounds().toFloat().withWidth (10.0f).withHeight (10.0f)
                               .withPosition ((float) capture.getRight() + 10.0f, (float) capture.getBounds().getCentreY() - 5.0f));
        }
    }
    g.setColour (colours::line);
    g.drawHorizontalLine (spaceLabel.getY() - 10, 20.0f, (float) getWidth() - 20.0f);
}

void CaptureEditor::resized()
{
    auto area = getLocalBounds().reduced (20, 16);
    title.setBounds (area.removeFromTop (30));
    subtitle.setBounds (area.removeFromTop (20));
    area.removeFromTop (14);

    auto controls = area.removeFromTop (40);
    capture.setBounds (controls.removeFromLeft (190));
    controls.removeFromLeft (28);
    secondary.setBounds (controls.removeFromLeft (100));
    feel.setBounds (controls.removeFromRight (110).reduced (0, 5));
    area.removeFromTop (10);
    status.setBounds (area.removeFromTop (74));

    credit.setBounds (area.removeFromBottom (30));
    auto tokenRow = area.removeFromBottom (30);
    tokenLabel.setBounds (tokenRow.removeFromLeft (70));
    token.setBounds (tokenRow);
    area.removeFromBottom (8);
    auto spaceRow = area.removeFromBottom (30);
    spaceLabel.setBounds (spaceRow.removeFromLeft (70));
    space.setBounds (spaceRow);
    area.removeFromBottom (20);

    auto header = area.removeFromTop (26);
    openFolder.setBounds (header.removeFromRight (100).reduced (0, 1));
    filesLabel.setBounds (header);
    area.removeFromTop (6);
    for (auto* chip : chips)
    {
        if (area.getHeight() < 34)
        {
            chip->setVisible (false);
            continue;
        }
        chip->setVisible (true);
        chip->setBounds (area.removeFromTop (34));
        area.removeFromTop (5);
    }
}

void CaptureEditor::showFiles (const juce::Array<juce::File>& files)
{
    if (files == shown)
        return;
    shown = files;
    chips.clear();
    for (const auto& file : files)
        addAndMakeVisible (chips.add (new FileChip (file)));
    resized();
}

void CaptureEditor::timerCallback()
{
    refresh();
}

void CaptureEditor::refresh()
{
    using State = Transcriber::State;
    auto& job = processor.transcriber();
    const auto state = job.state();
    const auto capturing = processor.isCapturing();
    const auto working = state == State::working;

    capture.setEnabled (! working);
    capture.setButtonText (capturing ? "Stop and transcribe" : working ? "Transcribing..." : "Capture");
    secondary.setVisible (capturing || working);
    secondary.setButtonText (capturing ? "Discard" : "Cancel");
    feel.setEnabled (! working);

    juce::String text;
    if (processor.notice().isNotEmpty())
        text = processor.notice();
    else if (capturing && processor.isWaitingForPlayback())
        text = "Ready. Press play in your DAW, and stop playback when the part ends.";
    else if (capturing)
        text = "Capturing " + clock (processor.capturedSeconds()) + " of " + clock (CaptureProcessor::maxSeconds)
             + ". Stop playback when the part ends.";
    else if (working)
        text = job.status() + "  (" + clock (job.secondsRunning()) + ")";
    else if (state == State::failed)
        text = job.status();
    else if (state == State::done)
        text = "Done. Drop a file at the very start of the song (bar 1) and it lines up with your clip."
             + (job.status().isNotEmpty() ? "\n" + job.status() : juce::String());
    else if (state == State::idle && job.status() == "Cancelled.")
        text = "Cancelled.";
    else
        text = "Put this on the vocal's mixer track, press Capture, then play the song.";
    status.setText (text, juce::dontSendNotification);
    status.setColour (juce::Label::textColourId, state == State::failed && ! capturing ? colours::live : colours::text);

    const auto files = working ? juce::Array<juce::File>() : job.files();
    showFiles (files);
    filesLabel.setVisible (! files.isEmpty());
    openFolder.setVisible (! files.isEmpty());
    repaint (capture.getRight(), capture.getY(), 30, capture.getHeight());
}
