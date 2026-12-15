#pragma once
#include <juce_audio_processors/juce_audio_processors.h>
#include "Processor.h"

/** One returned MIDI file: drag it into the DAW, or double-click to show it in Explorer. */
class FileChip final : public juce::Component, public juce::SettableTooltipClient
{
public:
    explicit FileChip (juce::File);
    void paint (juce::Graphics&) override;
    void mouseDrag (const juce::MouseEvent&) override;
    void mouseDoubleClick (const juce::MouseEvent&) override;
    void mouseEnter (const juce::MouseEvent&) override  { repaint(); }
    void mouseExit (const juce::MouseEvent&) override   { repaint(); }
    const juce::File file;

private:
    bool dragging = false;
};

class CaptureEditor final : public juce::AudioProcessorEditor, private juce::Timer
{
public:
    explicit CaptureEditor (CaptureProcessor&);
    ~CaptureEditor() override;

    void paint (juce::Graphics&) override;
    void resized() override;

private:
    void timerCallback() override;
    void refresh();
    void showFiles (const juce::Array<juce::File>&);

    CaptureProcessor& processor;
    juce::Label title, subtitle, status, filesLabel, spaceLabel, tokenLabel, credit;
    juce::TextButton capture, secondary, openFolder;
    juce::ComboBox feel;
    juce::TextEditor space, token;
    juce::OwnedArray<FileChip> chips;
    juce::Array<juce::File> shown;
    juce::TooltipWindow tooltips { this, 600 };

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (CaptureEditor)
};
