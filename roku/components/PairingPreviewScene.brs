' Copyright (c) 2026 nostalgex-roku contributors, MIT License.
function NxPairingPreviewOrigin() as String
    info = CreateObject("roAppInfo")
    if not info.IsDev() or NxDataSpace() <> "nxtest" or NxSignedInKind() <> "plex" then return ""
    return NxToStr(info.GetValue("nx_pairing_preview_origin"))
end function

function offerPairingPreview() as Boolean
    if m.pairingPreviewOffered = true or m.library <> invalid or m.pairingPreviewTask <> invalid then return false
    origin = NxPairingPreviewOrigin()
    if origin = "" then return false
    m.pairingPreviewOffered = true
    servers = ParseJson(NxPlexRegistry().Read("servers"))
    if type(servers) <> "roArray" then return false
    enabled = NxServersOn(servers, NxSavedServerChoices())
    sources = []
    for i = 0 to servers.Count() - 1
        if enabled[i] then sources.Push(i)
    end for
    if sources.Count() <> 1 then
        m.pairingPreviewFinished = true
        showPairingPreviewDialog(["Server Sync needs exactly one enabled Plex server."], ["CONTINUE STANDALONE"])
        launchComplete()
        return true
    end if
    m.pairingPreviewOrigin = origin
    m.pairingPreviewSource = NxToStr(servers[sources[0]].machineIdentifier)
    if m.pairingPreviewSource = "" then return false
    if NxPreviewSavedToken(origin, m.pairingPreviewSource) <> "" then
        startPairingPreview()
    else
        showPairingPreviewDialog(["Use the shared TV guide from " + origin + " with your current Plex sign-in."], ["CONNECT", "CONTINUE STANDALONE"])
    end if
    launchComplete()
    return true
end function

sub onPairingPreviewButton()
    dialog = m.pairingPreviewDialog
    if dialog = invalid then return
    if m.pairingPreviewMenu = true then
        disconnect = dialog.buttonSelected = 1
        closePairingPreviewMenu()
        if disconnect then finishPairingPreview()
    else if m.pairingPreviewTask <> invalid then
        m.pairingPreviewTask.cancel = true
        dialog.message = ["Closing Server Sync…"]
    else if m.pairingPreviewFinished = true or dialog.buttonSelected <> 0 then
        finishPairingPreview()
    else
        startPairingPreview()
    end if
end sub

sub startPairingPreview(disconnect = false as Boolean)
    task = CreateObject("roSGNode", "PairingPreviewTask")
    task.origin = m.pairingPreviewOrigin
    task.providerServerId = m.pairingPreviewSource
    task.useTestCa = CreateObject("roAppInfo").GetValue("nx_pairing_preview_test_ca") = "1"
    task.disconnect = disconnect
    task.ObserveField("status", "onPairingPreviewStatus")
    task.ObserveField("sharedGuide", "onPairingPreviewGuide")
    m.pairingPreviewTask = task
    if disconnect then
        showPairingPreviewDialog(["Disconnecting this Roku from Server Sync…"], [])
    else
        showPairingPreviewDialog(["Connecting to your selected Plex server…"], ["CANCEL"])
    end if
    task.control = "run"
end sub

sub onPairingPreviewGuide()
    task = m.pairingPreviewTask
    if task = invalid or task.cancel then return
    guide = task.sharedGuide
    if guide = invalid then return
    if not NxIsNumber(guide.validUntil) then return
    if guide.validUntil <= CreateObject("roDateTime").AsSeconds() then return
    if m.pairingPreviewGuide = invalid then
        closePairingPreviewDialog()
        m.top.FindNode("title").visible = false
        view = CreateObject("roSGNode", "GuideView")
        view.serverPreview = true
        view.ObserveField("action", "onPairingPreviewGuideAction")
        m.pairingPreviewGuide = view
        m.top.AppendChild(view)
    end if
    m.pairingPreviewGuide.guide = guide
end sub

sub onPairingPreviewGuideAction()
    view = m.pairingPreviewGuide
    if view = invalid then return
    if view.action = "serverSyncOptions" then
        showPairingPreviewDialog(["This Roku uses the shared guide and plays through Plex."], ["KEEP WATCHING", "DISCONNECT AND USE STANDALONE"])
        m.pairingPreviewMenu = true
        return
    end if
    expired = view.action = "serverGuideExpired"
    if not expired and view.action <> "serverPreviewClosed" then return
    view.UnobserveField("action")
    m.top.RemoveChild(view)
    m.pairingPreviewGuide = invalid
    m.top.FindNode("title").visible = true
    if m.pairingPreviewTask <> invalid then
        if expired and not m.pairingPreviewTask.cancel then
            showPairingPreviewDialog(["Waiting for the shared guide…"], ["CANCEL"])
            onPairingPreviewGuide()
        else if not m.pairingPreviewTask.cancel then
            m.pairingPreviewExit = true
            m.pairingPreviewTask.cancel = true
        end if
    else if m.pairingPreviewStandalone = true then
        continueAfterServerSync()
    else if m.pairingPreviewMessage <> invalid then
        showPairingPreviewResult()
    end if
end sub

sub onPairingPreviewStatus()
    dialog = m.pairingPreviewDialog
    task = m.pairingPreviewTask
    if task = invalid then return
    if task.status = "resolving" then return
    if task.status = "approval" then
        if dialog <> invalid and not task.cancel then dialog.message = ["Open Server Sync in web Settings and approve the TV code " + task.userCode + "."]
        return
    end if
    if task.status = "guide" then
        if dialog <> invalid and not task.cancel and m.pairingPreviewMenu <> true then dialog.message = ["Reading the shared guide…"]
        return
    end if
    if task.status = "guide_waiting" or task.status = "guide_locked" then
        if task.status = "guide_locked" and m.pairingPreviewGuide <> invalid then
            m.pairingPreviewGuide.callFunc("closeExpiredSharedGuide")
        else if dialog <> invalid and not task.cancel then
            dialog.message = ["Waiting for the shared guide…"]
        end if
        return
    end if
    task.UnobserveField("status")
    task.UnobserveField("sharedGuide")
    m.pairingPreviewTask = invalid
    if task.status = "closed" and m.pairingPreviewExit then
        m.top.leave = true
        return
    end if
    if task.status = "disconnected" then
        m.pairingPreviewStandalone = true
        if m.pairingPreviewGuide <> invalid then
            m.pairingPreviewGuide.callFunc("closeServerPreview")
        else
            continueAfterServerSync()
        end if
        return
    end if
    m.pairingPreviewStandalone = false
    if dialog = invalid and m.pairingPreviewGuide = invalid then return
    messages = {
        closed: "Server Sync stopped. Your pairing is saved."
        cancelled: "Server Sync cancelled."
        denied: "The pairing request was denied in web Settings."
        expired: "The pairing request expired."
        proof_failed: "The server could not verify this TV's Plex sign-in and selected server."
        plex_unreachable: "This Roku could not connect securely to the selected Plex server."
        pair_again: "This Roku’s pairing is no longer valid. Connect again to link it."
        renewal_failed: "The server could not reverify this Roku’s Plex access."
        guide_failed: "This Roku could not load the complete shared guide."
        issue_failed: "The server could not finish pairing this Roku."
        cleanup_failed: "The Roku cleared its pairing locally. The server could not confirm removal."
        unavailable: "Server Sync is unavailable at this HTTPS address."
    }
    m.pairingPreviewMessage = messages[task.status]
    if m.pairingPreviewGuide <> invalid then
        m.pairingPreviewGuide.callFunc("closeServerPreview")
    else
        showPairingPreviewResult()
    end if
end sub

sub showPairingPreviewResult()
    showPairingPreviewDialog([m.pairingPreviewMessage], ["CONNECT AGAIN", "CONTINUE STANDALONE"])
    m.pairingPreviewMessage = invalid
end sub

sub onPairingPreviewClosed()
    if m.pairingPreviewMenu = true then
        closePairingPreviewMenu()
        return
    end if
    closePairingPreviewDialog()
    if m.pairingPreviewTask <> invalid then
        m.pairingPreviewTask.cancel = true
        showPairingPreviewDialog(["Closing Server Sync…"], [])
    else
        m.top.leave = true
    end if
end sub

sub finishPairingPreview()
    if m.pairingPreviewTask <> invalid then
        m.pairingPreviewTask.disconnect = true
        m.pairingPreviewTask.cancel = true
        showPairingPreviewDialog(["Disconnecting this Roku from Server Sync…"], [])
    else
        if m.pairingPreviewOrigin <> invalid and m.pairingPreviewSource <> invalid then
            if NxPreviewSavedToken(m.pairingPreviewOrigin, m.pairingPreviewSource) <> "" then
                startPairingPreview(true)
                return
            end if
        end if
        continueAfterServerSync()
    end if
end sub

sub continueAfterServerSync()
    m.pairingPreviewStandalone = false
    closePairingPreview()
    m.top.SetFocus(true)
    afterSignIn()
end sub

sub closePairingPreviewMenu()
    m.pairingPreviewMenu = false
    closePairingPreviewDialog()
    if m.pairingPreviewGuide <> invalid then m.pairingPreviewGuide.SetFocus(true)
end sub

sub closePairingPreview()
    if m.pairingPreviewTask <> invalid then m.pairingPreviewTask.cancel = true
    if m.pairingPreviewGuide <> invalid then
        m.pairingPreviewGuide.callFunc("closeServerPreview")
    end if
    closePairingPreviewDialog()
end sub

sub showPairingPreviewDialog(messages as Object, buttons as Object)
    closePairingPreviewDialog()
    dialog = CreateObject("roSGNode", "StandardMessageDialog")
    dialog.title = "SERVER SYNC"
    dialog.message = messages
    dialog.buttons = buttons
    dialog.ObserveField("buttonSelected", "onPairingPreviewButton")
    dialog.ObserveField("wasClosed", "onPairingPreviewClosed")
    m.pairingPreviewDialog = dialog
    m.top.dialog = dialog
end sub

sub closePairingPreviewDialog()
    dialog = m.pairingPreviewDialog
    if dialog = invalid then return
    m.pairingPreviewDialog = invalid
    dialog.UnobserveField("buttonSelected")
    dialog.UnobserveField("wasClosed")
    dialog.close = true
end sub
