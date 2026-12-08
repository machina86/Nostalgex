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
    showPairingPreviewDialog(["Looking for Nostalgex servers on this network…"], ["ENTER SERVER ADDRESS", syncPickerExitLabel()])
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
    if m.pairingSwitchBrowsing = true then
        message = "Choose a Nostalgex server or enter its address."
        if buttons.Count() = 0 then message = "No servers found. Enter an address or cancel to keep your current server."
    end if
    buttons.Push("ENTER SERVER ADDRESS")
    buttons.Push(syncPickerExitLabel())
    showPairingPreviewDialog([message], buttons)
end sub

function syncPickerExitLabel() as String
    if m.pairingSwitchBrowsing = true then return "CANCEL"
    return "CONTINUE STANDALONE"
end function

sub cancelSyncServerPicker(restore = true as Boolean)
    stopSyncDiscovery()
    stopSyncAddressProbe()
    closePairingPreviewDialog()
    recovery = m.pairingRecoveryBrowse = true
    m.pairingRecoveryBrowse = false
    m.pairingSwitchBrowsing = false
    m.pairingSwitchOrigin = ""
    m.pairingAdvertisedId = ""
    m.pairingAddressEdit = false
    m.pairingAddressChoice = false
    if not restore then return
    if m.pairingPreviewGuide <> invalid then
        m.pairingPreviewGuide.SetFocus(true)
    else if m.pairingSwitchTarget = invalid and m.pairingPreviewTask <> invalid then
        showSyncGuideWaiting()
        onPairingPreviewGuide()
    else if recovery then
        m.pairingPreviewMessage = m.pairingRecoveryMessage
        showPairingPreviewResult()
    end if
end sub

sub showSyncAddressKeyboard(message as String, attempted = "" as String)
    m.pairingAdvertisedId = ""
    closePairingPreviewDialog()
    kb = CreateObject("roSGNode", "StandardKeyboardDialog")
    kb.title = "NOSTALGEX SERVER ADDRESS"
    kb.message = [message]
    kb.text = m.pairingPreviewOrigin
    if m.pairingSwitchBrowsing = true and m.pairingSwitchOrigin <> "" then kb.text = m.pairingSwitchOrigin
    if attempted <> "" then kb.text = attempted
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
        if m.pairingSwitchBrowsing = true then
            cancelSyncServerPicker()
        else
            continueAfterServerSync()
        end if
        return
    end if
    if NxNormalizeSyncOrigin(kb.text) = "" then
        showSyncAddressKeyboard("Enter the server’s hostname or private LAN IP and port.", kb.text)
        return
    end if
    m.syncAddressInput = kb.text
    probeSyncAddress(m.syncAddressInput)
end sub

sub probeSyncAddress(address as String)
    task = CreateObject("roSGNode", "PairingPreviewTask")
    task.probeAddress = address
    task.ObserveField("addressResult", "onSyncAddressResult")
    m.syncAddressTask = task
    showPairingPreviewDialog(["Checking the server address…"], ["CANCEL"])
    task.control = "run"
end sub

sub stopSyncAddressProbe()
    task = m.syncAddressTask
    if task = invalid then return
    task.UnobserveField("addressResult")
    task.control = "stop"
    m.syncAddressTask = invalid
end sub

sub onSyncAddressResult()
    task = m.syncAddressTask
    if task = invalid then return
    result = task.addressResult
    stopSyncAddressProbe()
    if NxToStr(result.origin) <> "" then
        m.pairingAdvertisedId = result.id
        showSyncConfirmation(result.origin)
    else if result.error = "https_unavailable" then
        showPairingPreviewDialog(["Could not connect over HTTPS. Try this address over LAN HTTP?"], ["TRY LAN HTTP", "EDIT ADDRESS"])
    else
        message = "Could not connect to Nostalgex Server at this address. Check the address and port."
        if result.error = "certificate" then message = "This Roku could not verify the server’s HTTPS certificate. Check the hostname and certificate."
        showSyncAddressKeyboard(message, m.syncAddressInput)
    end if
end sub

sub showSyncConfirmation(origin as String)
    m.pairingAddressEdit = true
    detail = "Only continue if you trust this Nostalgex server with your Plex sign-in."
    if Left(origin, 7) = "http://" then detail = "This TV will use LAN HTTP and show a setup code to approve in web Settings."
    if m.pairingSwitchBrowsing = true then
        m.pairingSwitchOrigin = origin
        change = "Switching disconnects the current sync server."
        if m.pairingRecoveryBrowse = true then change = "This starts Server Sync setup again and clears the saved pairing on this Roku."
        showPairingPreviewDialog(["Connect to " + origin + "?", change, detail], ["SWITCH SERVER", "EDIT ADDRESS", "CANCEL"])
    else
        m.pairingPreviewOrigin = origin
        showPairingPreviewDialog(["Connect to " + origin + "?", detail], ["CONNECT", "EDIT ADDRESS", "CONTINUE STANDALONE"])
    end if
end sub

sub onPairingPreviewButton()
    dialog = m.pairingPreviewDialog
    if dialog = invalid then return
    selected = dialog.buttonSelected
    if selected < 0 or selected >= dialog.buttons.Count() then return
    label = dialog.buttons[selected]
    if m.syncAddressTask <> invalid then
        stopSyncAddressProbe()
        showSyncAddressKeyboard("Enter the server’s hostname or private LAN IP and port.", m.syncAddressInput)
    else if dialog.buttons[0] = "TRY LAN HTTP" then
        candidates = NxSyncAddressCandidates(m.syncAddressInput)
        if selected = 0 and candidates.Count() = 2 then
            probeSyncAddress(candidates[1])
        else
            showSyncAddressKeyboard("Enter the server’s hostname or private LAN IP and port.", m.syncAddressInput)
        end if
    else if m.pairingPreviewMenu = true then
        disconnect = dialog.buttonSelected = 1
        closePairingPreviewMenu()
        if disconnect then finishPairingPreview()
    else if label = "CHANGE SYNC SERVER" then
        m.pairingRecoveryMessage = dialog.message[0]
        beginSyncServerSwitch(true)
    else if m.pairingPreviewTask <> invalid and m.pairingSwitchBrowsing <> true then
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
            showSyncAddressKeyboard("Enter the server’s hostname or private LAN IP and port.")
        else if m.pairingSwitchBrowsing = true then
            cancelSyncServerPicker()
        else
            finishPairingPreview()
        end if
    else if m.pairingAddressEdit = true and dialog.buttonSelected = 1 then
        showSyncAddressKeyboard("Enter the server’s hostname or private LAN IP and port.")
    else if m.pairingSwitchBrowsing = true then
        if dialog.buttonSelected = 0 then
            confirmSyncServerSwitch()
        else
            cancelSyncServerPicker()
        end if
    else if label = "CONTINUE STANDALONE" and dialog.buttons[0] = "CONNECT AGAIN" and m.pairingManual then
        NxPreviewForgetToken()
        continueAfterServerSync()
    else if dialog.buttonSelected <> 0 then
        finishPairingPreview()
    else
        startPairingPreview()
    end if
end sub

sub beginSyncServerSwitch(recovery as Boolean)
    m.pairingRecoveryBrowse = recovery
    m.pairingSwitchBrowsing = true
    m.pairingSwitchOrigin = ""
    m.pairingAdvertisedId = ""
    startSyncDiscovery()
end sub

sub confirmSyncServerSwitch()
    recovery = m.pairingRecoveryBrowse = true
    saved = NxSavedSyncLink()
    if not recovery and saved <> invalid and m.pairingSwitchOrigin = NxSavedSyncOrigin() then
        if m.pairingAdvertisedId = "" or m.pairingAdvertisedId = saved.serverId then
            cancelSyncServerPicker()
            return
        end if
    end if
    m.pairingSwitchTarget = { origin: m.pairingSwitchOrigin, id: m.pairingAdvertisedId, forget: recovery }
    cancelSyncServerPicker(false)
    if not recovery then
        finishPairingPreview()
    else if m.pairingPreviewTask <> invalid then
        m.pairingPreviewTask.cancel = true
        showPairingPreviewDialog(["Closing the previous connection…"], [])
    else
        connectSwitchedSyncServer()
    end if
end sub

sub connectSwitchedSyncServer()
    target = m.pairingSwitchTarget
    m.pairingSwitchTarget = invalid
    if target.forget then NxPreviewForgetToken()
    m.pairingPreviewOrigin = target.origin
    m.pairingAdvertisedId = target.id
    m.pairingManual = true
    startPairingPreview()
end sub

sub startPairingPreview(disconnect = false as Boolean)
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
    task.useTestCa = not task.manualOrigin and CreateObject("roAppInfo").GetValue("nx_pairing_preview_test_ca") = "1"
    task.disconnect = disconnect
    task.ObserveField("status", "onPairingPreviewStatus")
    task.ObserveField("sharedGuide", "onPairingPreviewGuide")
    task.ObserveField("guideNotice", "onPairingGuideNotice")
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
        if m.pairingSwitchBrowsing = true then return
        closePairingPreviewDialog()
        m.top.FindNode("title").visible = false
        view = CreateObject("roSGNode", "GuideView")
        view.serverPreview = true
        view.syncOrigin = task.origin
        view.ObserveField("action", "onPairingPreviewGuideAction")
        m.pairingPreviewGuide = view
        m.top.AppendChild(view)
    end if
    m.pairingPreviewGuide.sharedSyncStatus = task.guideNotice
    m.pairingPreviewGuide.guide = guide
end sub

sub onPairingGuideNotice()
    task = m.pairingPreviewTask
    view = m.pairingPreviewGuide
    if task = invalid or task.cancel or view = invalid then return
    view.sharedSyncStatus = task.guideNotice
end sub

sub onPairingPreviewGuideAction()
    view = m.pairingPreviewGuide
    if view = invalid then return
    if view.action = "serverSyncChange" then
        beginSyncServerSwitch(false)
        return
    end if
    if view.action = "serverSyncOptions" or view.action = "serverSyncStandalone" then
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
            if m.pairingSwitchBrowsing <> true then
                showSyncGuideWaiting()
                onPairingPreviewGuide()
            end if
        else if not m.pairingPreviewTask.cancel then
            m.pairingPreviewExit = true
            m.pairingPreviewTask.cancel = true
        end if
    else if m.pairingSwitchTarget <> invalid then
        connectSwitchedSyncServer()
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
    if m.pairingApprovalQr = true and task.status <> "http_setup" and task.status <> "approval" then
        showPairingPreviewDialog(["Pairing your Roku…"], ["CANCEL"])
        dialog = m.pairingPreviewDialog
    end if
    if task.status = "checking_server" then
        if dialog <> invalid and not task.cancel then dialog.message = ["Checking your Nostalgex server…"]
        return
    end if
    if task.status = "resolving" then return
    if task.status = "http_setup" then
        if dialog <> invalid and not task.cancel then showPairingApproval(task.origin, task.httpCode)
        return
    end if
    if task.status = "verifying" then
        if dialog <> invalid and not task.cancel then dialog.message = ["Verifying the selected Plex server…"]
        return
    end if
    if task.status = "approval" then
        if dialog <> invalid and not task.cancel then showPairingApproval(task.origin, task.userCode)
        return
    end if
    if task.status = "guide" then
        if dialog <> invalid and not task.cancel and m.pairingPreviewMenu <> true and m.pairingSwitchBrowsing <> true then dialog.message = ["Reading the shared guide…"]
        return
    end if
    if task.status = "guide_waiting" or task.status = "guide_locked" then
        if task.status = "guide_locked" and m.pairingPreviewGuide <> invalid then
            m.pairingPreviewGuide.callFunc("closeExpiredSharedGuide")
        else if dialog <> invalid and not task.cancel and m.pairingSwitchBrowsing <> true then
            showSyncGuideWaiting()
        end if
        return
    end if
    task.UnobserveField("status")
    task.UnobserveField("sharedGuide")
    task.UnobserveField("guideNotice")
    m.pairingPreviewTask = invalid
    if m.pairingSwitchTarget <> invalid then
        if m.pairingPreviewGuide <> invalid then
            m.pairingPreviewGuide.callFunc("closeServerPreview")
        else
            connectSwitchedSyncServer()
        end if
        return
    end if
    if m.pairingSwitchBrowsing = true and m.pairingRecoveryBrowse <> true then
        stopSyncDiscovery()
        stopSyncAddressProbe()
        m.pairingSwitchBrowsing = false
        m.pairingAddressChoice = false
    end if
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
        http_approval_failed: "The web approval expired or the shared lineup changed. Connect again for a new HTTP setup code."
        cleanup_failed: "The Roku cleared its pairing locally. The server could not confirm removal."
        unavailable: "Could not connect to Nostalgex Server. Check the address, certificate or LAN HTTP setup code."
        server_not_ready: "The server is reachable. Enable Server Sync in the web app and wait for its guide to be ready."
        server_changed: "This address belongs to a different Nostalgex server. Choose Change Sync Server to pair again."
        discovery_mismatch: "The server at this address differs from the discovery reply. Check the address and choose again."
    }
    m.pairingPreviewMessage = messages[task.status]
    if m.pairingSwitchBrowsing = true and m.pairingRecoveryBrowse = true then
        m.pairingRecoveryMessage = m.pairingPreviewMessage
        m.pairingPreviewMessage = invalid
        return
    end if
    if m.pairingPreviewGuide <> invalid then
        m.pairingPreviewGuide.callFunc("closeServerPreview")
    else
        showPairingPreviewResult()
    end if
end sub

sub showPairingPreviewResult()
    buttons = ["CONNECT AGAIN", "CONTINUE STANDALONE"]
    m.pairingAddressEdit = false
    if m.pairingManual then buttons = ["CONNECT AGAIN", "CHANGE SYNC SERVER", "CONTINUE STANDALONE"]
    showPairingPreviewDialog([m.pairingPreviewMessage], buttons)
    m.pairingPreviewMessage = invalid
end sub

sub showSyncGuideWaiting()
    buttons = ["CANCEL"]
    if m.pairingManual then buttons.Push("CHANGE SYNC SERVER")
    showPairingPreviewDialog(["Waiting for the shared guide…"], buttons)
end sub

sub onPairingPreviewClosed()
    if m.syncAddressTask <> invalid then
        stopSyncAddressProbe()
        showSyncAddressKeyboard("Enter the server’s hostname or private LAN IP and port.", m.syncAddressInput)
        return
    end if
    if m.pairingSwitchTarget <> invalid then return
    if m.pairingSwitchBrowsing = true then
        cancelSyncServerPicker()
        return
    end if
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
    stopSyncAddressProbe()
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

sub showPairingApproval(origin as String, code as String)
    url = NxPairingApprovalUrl(origin, code)
    modules = invalid
    if url <> "" then modules = NxQrMatrix(url)
    if modules <> invalid then
        dialog = CreateObject("roSGNode", "PairingApprovalDialog")
        if dialog <> invalid then
            qr = dialog.FindNode("approvalQr")
            caption = dialog.FindNode("approvalCode")
            if qr <> invalid and caption <> invalid then
                NxQrDraw(qr, modules, 280, 4)
                caption.text = code
                closePairingPreviewDialog()
                dialog.ObserveField("buttonSelected", "onPairingApprovalCancel")
                dialog.ObserveField("wasClosed", "onPairingPreviewClosed")
                m.pairingApprovalQr = true
                m.pairingPreviewDialog = dialog
                m.top.dialog = dialog
                return
            end if
        end if
    end if
    showPairingPreviewDialog(["Enter this TV code in web Server Sync and select APPROVE TV:", code], ["CANCEL"])
end sub

sub onPairingApprovalCancel()
    if m.pairingPreviewTask = invalid then return
    m.pairingPreviewTask.cancel = true
    showPairingPreviewDialog(["Closing Server Sync…"], [])
end sub

sub closePairingPreviewDialog()
    dialog = m.pairingPreviewDialog
    m.pairingApprovalQr = false
    if dialog = invalid then return
    m.pairingPreviewDialog = invalid
    dialog.UnobserveField("buttonSelected")
    dialog.UnobserveField("wasClosed")
    dialog.close = true
end sub
