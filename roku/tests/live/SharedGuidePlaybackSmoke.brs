' Copyright (c) 2026 nostalgex-roku contributors, MIT License.
' Run with source/guide/TuneQueue.brs and components/GuideView.brs.
sub Main()
    preparePlayback("playing")
    onTick()
    checkPlayback(m.video.control = "play" and not m.leaving, "expiry leaves fullscreen playback running")
    tune(1)
    startTune(1)
    checkPlayback(m.tuned = 0 and m.video.control = "play", "an expired schedule cannot start a new tune")

    m.top.guide = { cacheTag: m.sharedGuideCacheTag, validUntil: nowSec() + 60 }
    onGuide()
    checkPlayback(not sharedGuideExpired() and m.video.control = "play", "background update renews the guide without restarting playback")

    preparePlayback("buffering")
    onTick()
    checkPlayback(not m.leaving, "an established stream can recover from buffering")
    m.video.state = "finished"
    onVideoState()
    checkPlayback(m.video.control = "stop" and m.top.action = "serverGuideExpired", "a finished stream waits for a fresh guide before advancing")

    preparePlayback("buffering")
    m.sawPlaying = false
    onTick()
    checkPlayback(m.top.action = "serverGuideExpired", "a stream that never started does not hold the waiting screen")

    preparePlayback("playing")
    m.sharedGuideValidUntil = nowSec() + 60
    closeExpiredSharedGuide()
    checkPlayback(m.video.control = "stop" and m.top.action = "serverGuideExpired", "explicit loss of guide authorization still stops playback")
    print "SHARED GUIDE PLAYBACK SMOKE PASSED"
end sub

sub preparePlayback(state as String)
    m.top = { serverPreview: true, action: "" }
    m.channels = [{ id: 1 }, { id: 2 }]
    m.tuned = 0
    m.sharedGuideCacheTag = "cached"
    m.sharedGuideValidUntil = nowSec() - 1
    m.fullscreen = true
    m.sawPlaying = true
    m.leaving = false
    m.serverGuideExpired = false
    m.video = { state: state, control: "play" }
    m.tick = {}
    m.deadlineTimer = {}
    m.starveTimer = {}
    m.tuneQueue = NxTuneQueue()
end sub

sub checkPlayback(condition as Boolean, description as String)
    if condition then return
    print "SHARED GUIDE PLAYBACK FAILED: "; description
    stop
end sub

function NxRegSection(name as String) as Object
    return { Exists: function(key as String) as Boolean
        return false
    end function }
end function
