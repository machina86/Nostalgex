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
        showPairingPreviewDialog(["The preview needs exactly one enabled Plex server."], ["CONTINUE STANDALONE"])
        launchComplete()
        return true
    end if
    m.pairingPreviewOrigin = origin
    m.pairingPreviewSource = NxToStr(servers[sources[0]].machineIdentifier)
    if m.pairingPreviewSource = "" then return false
    showPairingPreviewDialog(["Pair with " + origin + " to try the shared TV guide and Plex playback. The test runs for up to 90 seconds."], ["TEST PAIRING", "CONTINUE STANDALONE"])
    launchComplete()
    return true
end function

sub onPairingPreviewButton()
    dialog = m.pairingPreviewDialog
    if dialog = invalid then return
    if m.pairingPreviewTask <> invalid then
        m.pairingPreviewTask.cancel = true
        dialog.message = ["Stopping the Server Sync test…"]
    else if m.pairingPreviewFinished = true or dialog.buttonSelected <> 0 then
        finishPairingPreview()
    else
        task = CreateObject("roSGNode", "PairingPreviewTask")
        task.origin = m.pairingPreviewOrigin
        task.providerServerId = m.pairingPreviewSource
        task.useTestCa = CreateObject("roAppInfo").GetValue("nx_pairing_preview_test_ca") = "1"
        task.ObserveField("status", "onPairingPreviewStatus")
        task.ObserveField("sharedGuide", "onPairingPreviewGuide")
        m.pairingPreviewTask = task
        showPairingPreviewDialog(["Connecting to your selected Plex server…"], ["CANCEL TEST"])
        task.control = "run"
    end if
end sub

sub onPairingPreviewGuide()
    task = m.pairingPreviewTask
    if task = invalid or task.cancel then return
    guide = task.sharedGuide
    if guide = invalid then return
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
    if view = invalid or view.action <> "serverPreviewClosed" then return
    view.UnobserveField("action")
    m.top.RemoveChild(view)
    m.pairingPreviewGuide = invalid
    m.top.FindNode("title").visible = true
    if m.pairingPreviewTask <> invalid then
        m.pairingPreviewTask.cancel = true
        showPairingPreviewDialog(["Removing the test device…"], [])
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
        if dialog <> invalid and not task.cancel then dialog.message = ["Reading the shared guide…"]
        return
    end if
    task.UnobserveField("status")
    task.UnobserveField("sharedGuide")
    m.pairingPreviewTask = invalid
    if dialog = invalid and m.pairingPreviewGuide = invalid then return
    messages = {
        verified: "Shared guide loaded (" + task.airingCount.ToStr() + " airings). The test device was removed."
        cancelled: "Pairing test cancelled."
        denied: "The pairing request was denied in web Settings."
        expired: "The pairing request expired."
        proof_failed: "The server could not verify this TV's Plex sign-in and selected server."
        plex_unreachable: "This Roku could not connect securely to the selected Plex server."
        renewal_failed: "Pairing succeeded, but renewal failed. The test device was removed."
        guide_failed: "Pairing and renewal passed, but the shared guide could not be read. The test device was removed."
        guide_empty: "Pairing and renewal passed. The shared guide returned no airings for the selected server. The test device was removed."
        issue_failed: "The server could not finish issuing the test device."
        cleanup_failed: "The test could not confirm device removal. Check the server's authorized devices."
        unavailable: "The HTTPS pairing preview is unavailable on that server."
    }
    m.pairingPreviewMessage = messages[task.status]
    if m.pairingPreviewGuide <> invalid then
        m.pairingPreviewGuide.callFunc("closeServerPreview")
    else
        showPairingPreviewResult()
    end if
end sub

sub showPairingPreviewResult()
    showPairingPreviewDialog([m.pairingPreviewMessage], ["TEST AGAIN", "CONTINUE STANDALONE"])
    m.pairingPreviewMessage = invalid
end sub

sub onPairingPreviewClosed()
    closePairingPreviewDialog()
    if m.pairingPreviewTask <> invalid then
        m.pairingPreviewTask.cancel = true
        showPairingPreviewDialog(["Removing the test device…"], [])
    else
        m.top.leave = true
    end if
end sub

sub finishPairingPreview()
    closePairingPreview()
    m.top.SetFocus(true)
    afterSignIn()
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
    dialog.title = "SERVER SYNC PREVIEW"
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
