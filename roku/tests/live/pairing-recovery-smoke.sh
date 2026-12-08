#!/bin/bash
# Run the real recovery dialog handlers with stand-ins for Roku's system dialogs.
set -euo pipefail
cd "$(dirname "$0")/../.."
brs=${BRS:-$(npx -y -p @rokucommunity/brs@0.47.6 -c 'command -v brs')}
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
mkdir "$fixture/components"
for name in StandardMessageDialog StandardKeyboardDialog; do
    cat >"$fixture/components/$name.xml" <<EOF
<component name="$name" extends="Node"><interface>
  <field id="title" type="string"/><field id="message" type="array"/><field id="buttons" type="array"/>
  <field id="buttonSelected" type="integer"/><field id="wasClosed" type="boolean"/>
  <field id="close" type="boolean"/><field id="text" type="string"/>
</interface></component>
EOF
done
cat >"$fixture/components/PairingApprovalDialog.xml" <<'EOF'
<component name="PairingApprovalDialog" extends="Group">
  <interface><field id="buttonSelected" type="integer"/><field id="wasClosed" type="boolean"/><field id="close" type="boolean"/></interface>
  <children><Group id="approvalQr"/><Label id="approvalCode"/></children>
</component>
EOF
sed 's/extends="Task"/extends="Node"/; /<script /d; /<interface>/a\
  <field id="control" type="string"/>
' \
    components/PairingPreviewTask.xml >"$fixture/components/PairingPreviewTask.xml"
cat >"$fixture/main.brs" <<'EOF'
sub Main()
    m.top = { dialog: invalid, SetFocus: function(focus as Boolean) as Boolean
        return focus
    end function }
    m.pairingManual = true
    m.pairingPreviewOrigin = "https://previous.example.test"
    m.pairingPreviewSource = "plex-source"
    NxPreviewSaveToken(m.pairingPreviewOrigin, m.pairingPreviewSource, "nx_device_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "old-id")
    m.pairingPreviewMessage = "The saved server is unreachable."
    showPairingPreviewResult()
    chooseRecoveryButton(0)
    checkRecovery(m.pairingPreviewTask.origin = m.pairingPreviewOrigin and NxSavedSyncOrigin() = m.pairingPreviewOrigin, "retry uses saved server")

    m.pairingPreviewTask.status = "guide_waiting"
    onPairingPreviewStatus()
    chooseRecoveryButton(1)
    checkRecovery(m.pairingSwitchBrowsing = true and m.syncDiscoveryTask.discover, "waiting screen opens discovery")
    m.pairingPreviewTask.status = "server_changed"
    onPairingPreviewStatus()
    checkRecovery(m.pairingSwitchBrowsing = true and m.syncDiscoveryTask <> invalid, "failed old task leaves picker open")
    chooseRecoveryButton(1)
    checkRecovery(m.pairingPreviewDialog.buttons[0] = "CONNECT AGAIN" and NxSavedSyncOrigin() = m.pairingPreviewOrigin, "cancel keeps pairing and returns to recovery")

    chooseRecoveryButton(1)
    chooseRecoveryButton(0)
    m.pairingPreviewDialog.text = "192.168.1.20:8111"
    m.pairingPreviewDialog.buttonSelected = 0
    onSyncAddress()
    checkRecovery(m.syncAddressTask.probeAddress = "192.168.1.20:8111", "bare address runs the normal probe")
    m.syncAddressTask.addressResult = { error: "https_unavailable" }
    onSyncAddressResult()
    checkRecovery(m.pairingPreviewDialog.buttons[0] = "TRY LAN HTTP" and m.syncAddressTask = invalid, "ambiguous HTTPS waits for a LAN HTTP choice")
    chooseRecoveryButton(0)
    checkRecovery(m.syncAddressTask.probeAddress = "http://192.168.1.20:8111", "LAN HTTP choice keeps the entered port")
    m.syncAddressTask.addressResult = { origin: "http://192.168.1.20:8111", id: "lan-id" }
    onSyncAddressResult()
    checkRecovery(m.pairingSwitchOrigin = "http://192.168.1.20:8111" and NxSavedSyncOrigin() = m.pairingPreviewOrigin, "successful LAN probe still requires confirmation")
    chooseRecoveryButton(1)
    m.pairingPreviewDialog.text = m.pairingPreviewOrigin
    m.pairingPreviewDialog.buttonSelected = 0
    onSyncAddress()
    m.syncAddressTask.addressResult = { origin: m.pairingPreviewOrigin, id: "replacement-id" }
    onSyncAddressResult()
    checkRecovery(NxSavedSyncOrigin() = m.pairingPreviewOrigin, "manual entry keeps the link until confirmation")
    chooseRecoveryButton(0)
    checkRecovery(NxSavedSyncOrigin() = "" and m.pairingPreviewTask.origin = m.pairingPreviewOrigin, "same address can be paired again")

    m.pairingPreviewTask.status = "guide_waiting"
    onPairingPreviewStatus()
    chooseRecoveryButton(1)
    m.syncDiscoveryTask.discovered = [{ name: "New server", id: "new-id", origin: "https://new.example.test", ready: true }]
    onSyncDiscovery()
    chooseRecoveryButton(0)
    previousTask = m.pairingPreviewTask
    chooseRecoveryButton(0)
    checkRecovery(previousTask.cancel and m.pairingPreviewTask.cancel and m.pairingSwitchTarget <> invalid, "switch waits for old task to stop")
    previousTask.status = "closed"
    onPairingPreviewStatus()
    checkRecovery(m.pairingPreviewTask.origin = "https://new.example.test" and m.pairingPreviewTask.advertisedServerId = "new-id", "discovery starts the selected server")

    NxPreviewSaveToken(m.pairingPreviewOrigin, m.pairingPreviewSource, "nx_device_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "new-id")
    m.pairingPreviewTask.status = "unavailable"
    onPairingPreviewStatus()
    chooseRecoveryButton(2)
    checkRecovery(NxSavedSyncOrigin() = "" and GetGlobalAA().continuedStandalone = true, "standalone clears offline pairing and resumes signed-in setup")

    m.pairingPreviewOrigin = "https://sync.example.test"
    startPairingPreview()
    m.pairingPreviewTask.userCode = "ABCD-2345"
    m.pairingPreviewTask.status = "approval"
    onPairingPreviewStatus()
    dialog = m.pairingPreviewDialog
    checkRecovery(m.pairingApprovalQr and dialog.FindNode("approvalQr").GetChildCount() > 1, "approval shows a rendered QR")
    checkRecovery(dialog.FindNode("approvalCode").text = "ABCD-2345", "approval keeps the manual code")
    m.pairingPreviewTask.status = "guide"
    onPairingPreviewStatus()
    checkRecovery(not m.pairingApprovalQr and m.pairingPreviewDialog.message[0] = "Reading the shared guide…", "progress removes the QR")

    m.pairingPreviewOrigin = "http://192.168.1.20:8081"
    startPairingPreview()
    m.pairingPreviewTask.httpCode = "0123-4567-89AB-CDEF-0123-4567-89AB-CDEF"
    m.pairingPreviewTask.status = "http_setup"
    onPairingPreviewStatus()
    checkRecovery(m.pairingApprovalQr, "LAN HTTP setup shows a QR for the long code")
    onPairingApprovalCancel()
    checkRecovery(not m.pairingApprovalQr and m.pairingPreviewTask.cancel, "cancel removes the QR and cancels pairing")

    startPairingPreview()
    m.pairingPreviewTask.httpCode = "0123-4567-89AB-CDEF-0123-4567-89AB-CDEF"
    m.pairingPreviewTask.status = "http_setup"
    onPairingPreviewStatus()
    m.pairingPreviewTask.status = "expired"
    onPairingPreviewStatus()
    checkRecovery(not m.pairingApprovalQr and m.pairingPreviewDialog.message[0] = "The pairing request expired.", "expiry removes the QR")

    hostLabel = "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefgh"
    m.pairingPreviewOrigin = "https://" + hostLabel + "." + hostLabel + "." + hostLabel + "." + hostLabel
    startPairingPreview()
    m.pairingPreviewTask.userCode = "ABCD-2345"
    m.pairingPreviewTask.status = "approval"
    onPairingPreviewStatus()
    checkRecovery(not m.pairingApprovalQr and m.pairingPreviewDialog.message[1] = "ABCD-2345", "oversized QR link keeps manual approval available")
    print "PAIRING RECOVERY SMOKE PASSED"
end sub

sub chooseRecoveryButton(index as Integer)
    m.pairingPreviewDialog.buttonSelected = index
    onPairingPreviewButton()
end sub

sub checkRecovery(condition as Boolean, description as String)
    if condition then return
    print "PAIRING RECOVERY FAILED: "; description
    stop
end sub

sub afterSignIn()
    GetGlobalAA().continuedStandalone = true
end sub

function NxServerSyncRegistry() as Object
    return {
        Read: function(key as String) as String
            return NxToStr(GetGlobalAA().syncFixture[key])
        end function
        Write: function(key as String, value as String) as Boolean
            if GetGlobalAA().syncFixture = invalid then GetGlobalAA().syncFixture = {}
            GetGlobalAA().syncFixture[key] = value
            return true
        end function
        Delete: function(key as String) as Boolean
            GetGlobalAA().syncFixture.Delete(key)
            return true
        end function
        Flush: function() as Boolean
            return true
        end function }
end function
EOF

# The interpreter reports missing observer hosts when calling handlers directly.
"$brs" --root "$fixture" source/util/Values.brs source/util/QrCode.brs source/guide/SharedGuide.brs \
    components/PairingPreviewScene.brs "$fixture/main.brs" >"$fixture/result" 2>&1 || {
    grep -v 'no active host node' "$fixture/result"
    exit 1
}
grep -v 'no active host node' "$fixture/result"
grep -qx 'PAIRING RECOVERY SMOKE PASSED' "$fixture/result"
! grep -q 'PAIRING RECOVERY FAILED' "$fixture/result"
