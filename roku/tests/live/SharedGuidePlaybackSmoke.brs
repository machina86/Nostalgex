' Copyright (c) 2026 nostalgex-roku contributors, MIT License.
' Run with source/guide/TuneQueue.brs and components/GuideView.brs.
sub Main()
    preparePlayback("playing")
    onTick()
    checkPlayback(m.video.control = "play" and not m.leaving, "expiry leaves fullscreen playback running")
    checkPlayback(GetGlobalAA().guideNodes.sharedGuideWait.visible, "expired listings are covered inside the guide")
    checkPlayback(not GetGlobalAA().guideNodes.sharedSyncBar.visible, "status bar stays hidden during fullscreen playback")
    tune(1)
    startTune(1)
    checkPlayback(m.tuned = 0 and m.video.control = "play", "an expired schedule cannot start a new tune")

    m.top.guide = { cacheTag: m.sharedGuideCacheTag, validUntil: nowSec() + 60 }
    onGuide()
    checkPlayback(not sharedGuideExpired() and m.video.control = "play", "background update renews the guide without restarting playback")
    checkPlayback(not GetGlobalAA().guideNodes.sharedGuideWait.visible, "fresh guide removes the waiting overlay")

    preparePlayback("playing")
    m.fullscreen = false
    m.gridHeight = 525
    m.guideText = { headerH: 58 }
    layoutSharedGuide()
    checkPlayback(m.gridHeight = 489 and m.viewHeight = 430, "status bar reserves space without clipping the listings")
    onTick()
    checkPlayback(not m.leaving and m.video.control = "play", "guide preview keeps the video while listings are refreshing")
    checkPlayback(GetGlobalAA().guideNodes.sharedSyncBar.visible, "status bar appears above the shared guide")
    checkPlayback(GetGlobalAA().guideNodes.sharedSyncLabel.text = "Waiting for the updated shared guide…", "guide expiry appears in the status bar")
    m.top.sharedSyncStatus = "Server Sync is busy. Retrying…"
    renderSharedSyncStatus()
    checkPlayback(GetGlobalAA().guideNodes.sharedSyncLabel.text = m.top.sharedSyncStatus, "the bar shows the current sync error")
    m.top.sharedSyncStatus = ""
    setSharedGuideWaiting(false)
    checkPlayback(GetGlobalAA().guideNodes.sharedSyncLabel.text = "Shared TV guide", "the healthy guide shows its source")
    m.top.serverPreview = false
    renderSharedSyncStatus()
    checkPlayback(not GetGlobalAA().guideNodes.sharedSyncBar.visible, "standalone guide has no sync bar")

    preparePlayback("stopped")
    m.fullscreen = false
    m.sawPlaying = false
    onTick()
    checkPlayback(not m.leaving and m.top.action = "", "an idle guide stays open across a temporary expiry")
    checkPlayback(GetGlobalAA().guideNodes.sharedGuideWait.visible, "the idle guide covers expired listings")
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

    preparePlayback("stopped")
    m.video.control = "stop"
    m.preparing = { task: { testId: "current" } }
    onStartDecision(decisionEvent("superseded"))
    checkPlayback(m.preparing.task.testId = "current", "an old Plex decision cannot take over a newer tune")
    onStartDecision(decisionEvent("current"))
    checkPlayback(m.preparing = invalid and m.video.control = "stop", "a Plex decision cannot start a tune after the guide expires")
    checkPlayback(m.resumeSharedTune and m.playing = invalid, "the refreshed guide can retry from its live position")
    print "SHARED GUIDE PLAYBACK SMOKE PASSED"
end sub

function decisionEvent(id as String) as Object
    return { node: { testId: id, IsSameNode: function(other as Object) as Boolean
        return m.testId = other.testId
    end function }, GetRoSGNode: function() as Object
        return m.node
    end function }
end function

sub preparePlayback(state as String)
    GetGlobalAA().guideNodes = { sharedGuideWait: { visible: false }, info: { visible: true },
        sharedSyncBar: { visible: false }, sharedSyncLabel: {}, grid: {}, sidebar: {}, gridBg: {},
        nowLine: {}, rows: {}, sharedGuideWaitBg: {} }
    m.top = { serverPreview: true, action: "", sharedSyncStatus: "", FindNode: function(id as String) as Object
        return GetGlobalAA().guideNodes[id]
    end function }
    m.channels = [{ id: 1 }, { id: 2 }]
    m.tuned = 0
    m.sharedGuideCacheTag = "cached"
    m.sharedGuideWaiting = false
    m.gridHeight = 489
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
