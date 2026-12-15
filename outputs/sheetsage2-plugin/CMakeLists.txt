cmake_minimum_required(VERSION 3.22)
project(ScoreCapture VERSION 0.1.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# JUCE is cloned into external/JUCE (see README); it is not committed.
add_subdirectory(external/JUCE)

juce_add_plugin(ScoreCapture
    COMPANY_NAME "Score Studio"
    PRODUCT_NAME "Score Capture"
    PLUGIN_MANUFACTURER_CODE Scst
    PLUGIN_CODE Sc2m
    FORMATS VST3 Standalone
    IS_SYNTH FALSE
    NEEDS_MIDI_INPUT FALSE
    NEEDS_MIDI_OUTPUT FALSE
    IS_MIDI_EFFECT FALSE
    EDITOR_WANTS_KEYBOARD_FOCUS TRUE
    COPY_PLUGIN_AFTER_BUILD FALSE
    VST3_CATEGORIES Fx Analyzer)

target_sources(ScoreCapture PRIVATE
    Source/Processor.cpp
    Source/Editor.cpp
    Source/Transcriber.cpp
    Source/Arranger.cpp)

target_compile_definitions(ScoreCapture PUBLIC
    JUCE_WEB_BROWSER=0
    JUCE_USE_CURL=0
    JUCE_USE_FLAC=1
    JUCE_VST3_CAN_REPLACE_VST2=0)

target_link_libraries(ScoreCapture
    PRIVATE
        juce::juce_audio_utils
        juce::juce_audio_formats
    PUBLIC
        juce::juce_recommended_config_flags
        juce::juce_recommended_warning_flags)

# A console check of the SheetSage2 round trip, without a DAW (see README).
juce_add_console_app(ScoreCaptureCheck PRODUCT_NAME "ScoreCaptureCheck")
target_sources(ScoreCaptureCheck PRIVATE Tools/Check.cpp Source/Transcriber.cpp Source/Arranger.cpp)
target_compile_definitions(ScoreCaptureCheck PRIVATE JUCE_WEB_BROWSER=0 JUCE_USE_CURL=0 JUCE_USE_FLAC=1)
target_link_libraries(ScoreCaptureCheck
    PRIVATE juce::juce_audio_formats juce::juce_events
    PUBLIC juce::juce_recommended_config_flags juce::juce_recommended_warning_flags)
