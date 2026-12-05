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
        if enabled[i] then sources.Push(NxToStr(servers[i].machineIdentifier))
    end for
    if sources.Count() <> 1 or sources[0] = "" then
        m.pairingPreviewFinished = true
        showPairingPreviewDialog(["The preview needs exactly one enabled Plex server."], ["CONTINUE STANDALONE"])
        launchComplete()
        return true
    end if
    m.pairingPreviewOrigin = origin
    m.pairingPreviewSource = sources[0]
    showPairingPreviewDialog(["Test pairing with " + origin + " using your current Plex sign-in. This preview tests the connection and then removes its test device."], ["TEST PAIRING", "CONTINUE STANDALONE"])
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
        m.pairingPreviewTask = task
        showPairingPreviewDialog(["Verifying the selected Plex server…"], ["CANCEL TEST"])
        task.control = "run"
    end if
end sub

sub onPairingPreviewStatus()
    dialog = m.pairingPreviewDialog
    task = m.pairingPreviewTask
    if task = invalid then return
    if task.status = "approval" then
        if dialog <> invalid and not task.cancel then dialog.message = ["Open Server Sync in web Settings and approve the TV code " + task.userCode + "."]
        return
    end if
    task.UnobserveField("status")
    m.pairingPreviewTask = invalid
    if dialog = invalid then return
    m.pairingPreviewFinished = true
    messages = {
        verified: "Pairing and renewal passed. The test device was removed."
        cancelled: "Pairing test cancelled."
        denied: "The pairing request was denied in web Settings."
        expired: "The pairing request expired."
        proof_failed: "The server could not verify this TV's Plex sign-in and selected server."
        renewal_failed: "Pairing succeeded, but renewal failed. The test device was removed."
        issue_failed: "The server could not finish issuing the test device."
        cleanup_failed: "The test could not confirm device removal. Check the server's authorized devices."
        unavailable: "The HTTPS pairing preview is unavailable on that server."
    }
    showPairingPreviewDialog([messages[task.status]], ["CONTINUE STANDALONE"])
end sub

sub onPairingPreviewClosed()
    finishPairingPreview()
end sub

sub finishPairingPreview()
    closePairingPreview()
    m.top.SetFocus(true)
    afterSignIn()
end sub

sub closePairingPreview()
    if m.pairingPreviewTask <> invalid then m.pairingPreviewTask.cancel = true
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
