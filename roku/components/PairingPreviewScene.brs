' Copyright (c) 2026 nostalgex-roku contributors, MIT License.
function NxPairingPreviewOrigin() as String
    info = CreateObject("roAppInfo")
    if not info.IsDev() or NxDataSpace() <> "nxtest" or NxSignedInKind() <> "plex" then return ""
    return NxToStr(info.GetValue("nx_pairing_preview_origin"))
end function

function offerPairingPreview(fromSettings = false as Boolean) as Boolean
    if NxSignedInKind() <> "plex" or m.pairingPreviewTask <> invalid then return false
    if not fromSettings and (m.pairingPreviewOffered = true or m.library <> invalid) then return false
    origin = NxPairingPreviewOrigin()
    m.pairingManual = origin = "" or fromSettings
    if m.pairingManual then origin = NxSavedSyncOrigin()
    if not fromSettings and origin = "" and NxServerSyncRegistry().Read("standalone") = "1" then return false
    m.pairingPreviewOffered = true
    m.pairingPreviewOrigin = origin
    m.pairingAdvertisedId = ""
    m.pairingAddressEdit = false
    servers = ParseJson(NxPlexRegistry().Read("servers"))
    if type(servers) <> "roArray" then return false
    enabled = NxServersOn(servers, NxSavedServerChoices())
    sources = []
    for i = 0 to servers.Count() - 1
        if enabled[i] then sources.Push(i)
    end for
    if sources.Count() <> 1 then
        if not fromSettings and origin = "" then return false
        saved = NxSavedSyncLink()
        if saved <> invalid and saved.origin = origin then m.pairingPreviewSource = NxToStr(saved.sourceId)
        m.pairingPreviewFinished = true
        showPairingPreviewDialog(["Server Sync needs exactly one enabled Plex server."], ["CONTINUE STANDALONE"])
        launchComplete()
        return true
    end if
    m.pairingPreviewFinished = false
    m.pairingPreviewExit = false
    m.pairingPreviewSource = NxToStr(servers[sources[0]].machineIdentifier)
    if m.pairingPreviewSource = "" then return false
    if m.pairingManual and (fromSettings or origin = "") then
        startSyncDiscovery()
    else if NxPreviewSavedToken(origin, m.pairingPreviewSource) <> "" then
        startPairingPreview()
    else
        showPairingPreviewDialog(["Use the shared TV guide from " + origin + " with your current Plex sign-in."], ["CONNECT", "CONTINUE STANDALONE"])
    end if
    launchComplete()
    return true
end function

sub startSyncDiscovery()
    task = CreateObject("roSGNode", "PairingPreviewTask")
    task.discover = true
    task.ObserveField("discovered", "onSyncDiscovery")
    m.syncDiscoveryTask = task
    m.syncDiscoveryChoices = []
    m.pairingAddressChoice = true
    showPairingPreviewDialog(["Looking for Nostalgex servers on this network…"], ["ENTER SERVER ADDRESS", "CONTINUE STANDALONE"])
    task.control = "run"
end sub

sub stopSyncDiscovery()
    task = m.syncDiscoveryTask
    if task = invalid then return
    task.UnobserveField("discovered")
    task.control = "stop"
    m.syncDiscoveryTask = invalid
end sub

sub onSyncDiscovery()
    task = m.syncDiscoveryTask
    if task = invalid then return
    m.syncDiscoveryChoices = task.discovered
    task.UnobserveField("discovered")
    m.syncDiscoveryTask = invalid
    buttons = []
    for each candidate in m.syncDiscoveryChoices
        label = candidate.name + " (" + candidate.origin + ")"
        if not candidate.ready then label = label + " — NOT READY"
        buttons.Push(label)
    end for
    message = "Choose a Nostalgex server, enter an address, or continue standalone."
    if buttons.Count() = 0 then message = "No servers found. Enter your server's address or continue standalone."
    buttons.Push("ENTER SERVER ADDRESS")
    buttons.Push("CONTINUE STANDALONE")
    showPairingPreviewDialog([message], buttons)
end sub

sub showSyncAddressKeyboard(message as String)
    m.pairingAdvertisedId = ""
    closePairingPreviewDialog()
    kb = CreateObject("roSGNode", "StandardKeyboardDialog")
    kb.title = "NOSTALGEX SERVER ADDRESS"
    kb.message = [message]
    kb.text = m.pairingPreviewOrigin
    kb.buttons = ["CONTINUE", "CANCEL"]
    kb.ObserveField("buttonSelected", "onSyncAddress")
    kb.ObserveField("wasClosed", "onPairingPreviewClosed")
    m.pairingPreviewDialog = kb
    m.top.dialog = kb
end sub

sub onSyncAddress()
    kb = m.pairingPreviewDialog
    if kb = invalid then return
    if kb.buttonSelected <> 0 then
        continueAfterServerSync()
        return
    end if
    origin = NxNormalizeSyncOrigin(kb.text)
    if origin = "" then
        showSyncAddressKeyboard("Use the address of Nostalgex Server. For private LAN HTTP, enter the full address starting with http://.")
        return
    end if
    showSyncConfirmation(origin)
end sub

sub showSyncConfirmation(origin as String)
    m.pairingPreviewOrigin = origin
    m.pairingAddressEdit = true
    detail = "Only continue if you trust this Nostalgex server with your Plex sign-in."
    if Left(origin, 7) = "http://" then detail = "A one-time setup code from trusted web Settings protects the Plex sign-in."
    showPairingPreviewDialog(["Connect to " + origin + "?", detail], ["CONNECT", "EDIT ADDRESS", "CONTINUE STANDALONE"])
end sub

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
    else if m.pairingPreviewFinished = true then
        finishPairingPreview()
    else if m.pairingAddressChoice = true then
        stopSyncDiscovery()
        m.pairingAddressChoice = false
        choice = dialog.buttonSelected
        if choice >= 0 and choice < m.syncDiscoveryChoices.Count() then
            candidate = m.syncDiscoveryChoices[choice]
            m.pairingAdvertisedId = candidate.id
            showSyncConfirmation(candidate.origin)
        else if choice = m.syncDiscoveryChoices.Count() then
            showSyncAddressKeyboard("Enter the address of your Nostalgex Server, including its port if needed. For LAN HTTP, include http://.")
        else
            finishPairingPreview()
        end if
    else if m.pairingAddressEdit = true and dialog.buttonSelected = 1 then
        showSyncAddressKeyboard("Enter the address of your Nostalgex Server, including its port if needed. For LAN HTTP, include http://.")
    else if dialog.buttonSelected <> 0 then
        finishPairingPreview()
    else
        startPairingPreview()
    end if
end sub

sub showRokuHttpInvite()
    closePairingPreviewDialog()
    kb = CreateObject("roSGNode", "StandardKeyboardDialog")
    kb.title = "LAN HTTP SETUP CODE"
    kb.message = ["In Nostalgex web Settings, open Server Sync and choose Create HTTP Setup Code. Enter that code here."]
    kb.buttons = ["CONNECT", "CANCEL"]
    kb.ObserveField("buttonSelected", "onRokuHttpInvite")
    kb.ObserveField("wasClosed", "onPairingPreviewClosed")
    m.pairingPreviewDialog = kb
    m.top.dialog = kb
end sub

sub onRokuHttpInvite()
    kb = m.pairingPreviewDialog
    if kb = invalid then return
    if kb.buttonSelected <> 0 then
        continueAfterServerSync()
        return
    end if
    invite = LCase(kb.text.Trim().Replace("-", "").Replace(" ", ""))
    kb.text = ""
    if not CreateObject("roRegex", "^[0-9a-f]{32}$", "").IsMatch(invite) then
        showRokuHttpInvite()
        return
    end if
    startPairingPreview(false, invite)
end sub

sub startPairingPreview(disconnect = false as Boolean, httpInvite = "" as String)
    if Left(m.pairingPreviewOrigin, 7) = "http://" and httpInvite = "" and not disconnect then
        if NxPreviewSavedToken(m.pairingPreviewOrigin, m.pairingPreviewSource) = "" then
            showRokuHttpInvite()
            return
        end if
    end if
    if m.guide <> invalid then
        m.pairingReturnRebuild = false
        m.resumeId = m.guide.callFunc("tunedChannelId", invalid)
        dropGuide()
    end if
    task = CreateObject("roSGNode", "PairingPreviewTask")
    task.origin = m.pairingPreviewOrigin
    task.providerServerId = m.pairingPreviewSource
    task.manualOrigin = m.pairingManual = true
    task.advertisedServerId = m.pairingAdvertisedId
    task.httpInvite = httpInvite
    task.useTestCa = not task.manualOrigin and CreateObject("roAppInfo").GetValue("nx_pairing_preview_test_ca") = "1"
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
    if task.status = "checking_server" then
        if dialog <> invalid and not task.cancel then dialog.message = ["Checking your Nostalgex server…"]
        return
    end if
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
        unavailable: "Could not connect to Nostalgex Server. Check the address, certificate or LAN HTTP setup code."
        http_invite_required: "This server needs a new HTTP setup code. Create one from trusted web Settings."
        server_not_ready: "The server is reachable. Enable Server Sync in the web app and wait for its guide to be ready."
        server_changed: "This address belongs to a different Nostalgex server. Continue standalone to clear the old pairing before connecting again."
        discovery_mismatch: "The server at this address differs from the discovery reply. Check the address and choose again."
    }
    m.pairingPreviewMessage = messages[task.status]
    if m.pairingPreviewGuide <> invalid then
        m.pairingPreviewGuide.callFunc("closeServerPreview")
    else
        showPairingPreviewResult()
    end if
end sub

sub showPairingPreviewResult()
    buttons = ["CONNECT AGAIN", "CONTINUE STANDALONE"]
    m.pairingAddressEdit = m.pairingManual and NxPreviewSavedToken(m.pairingPreviewOrigin, m.pairingPreviewSource) = ""
    if m.pairingAddressEdit then buttons = ["CONNECT AGAIN", "EDIT ADDRESS", "CONTINUE STANDALONE"]
    showPairingPreviewDialog([m.pairingPreviewMessage], buttons)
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
    else if m.pairingManual then
        continueAfterServerSync()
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
    m.pairingAddressChoice = false
    closePairingPreview()
    reg = NxServerSyncRegistry()
    reg.Write("standalone", "1")
    reg.Flush()
    if m.guide <> invalid then
        m.guide.SetFocus(true)
        if m.pairingReturnRebuild = true then
            m.pairingReturnRebuild = false
            m.guide.callFunc("enterChanging", invalid)
            startLibrary(true, true)
        end if
        return
    end if
    m.top.SetFocus(true)
    afterSignIn()
end sub

sub closePairingPreviewMenu()
    m.pairingPreviewMenu = false
    closePairingPreviewDialog()
    if m.pairingPreviewGuide <> invalid then m.pairingPreviewGuide.SetFocus(true)
end sub

sub closePairingPreview()
    stopSyncDiscovery()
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
