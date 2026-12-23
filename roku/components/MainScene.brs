' Eufy Cam Viewer for Roku: grid, full-screen live video, ring pop-up,
' settings. Behaviour follows the webOS app (see CLAUDE.md and ROKU.md).

sub init()
    m.home = m.top.findNode("home")
    m.grid = m.top.findNode("grid")
    m.status = m.top.findNode("status")
    m.empty = m.top.findNode("empty")
    m.viewer = m.top.findNode("viewer")
    m.video = m.top.findNode("video")
    m.popup = m.top.findNode("popup")
    m.popupVideo = m.top.findNode("popupVideo")
    m.popupPic = m.top.findNode("popupPic")
    m.settings = m.top.findNode("settings")
    m.settingsList = m.top.findNode("settingsList")
    m.events = m.top.findNode("events")
    m.camerasTask = m.top.findNode("camerasTask")

    m.clock = CreateObject("roTimespan")
    m.cameras = []
    m.viewerIndex = -1
    m.pop = invalid
    m.pendingCamera = ""
    m.logTasks = []
    m.dialogOpen = false

    m.grid.observeField("itemSelected", "onGridSelected")
    m.video.observeField("state", "onVideoState")
    m.popupVideo.observeField("state", "onPopupVideoState")
    m.settingsList.observeField("itemSelected", "onSettingSelected")
    m.camerasTask.observeField("done", "onCameras")
    m.events.observeField("event", "onBridgeEvent")
    m.events.observeField("connected", "onEventsConnected")
    m.top.findNode("picTimer").observeField("fire", "refreshPictures")
    m.top.findNode("popupTimer").observeField("fire", "popupTick")
    m.top.findNode("retryTimer").observeField("fire", "retryVideo")
    m.top.findNode("reconnectTimer").observeField("fire", "connect")

    loadSettings()
    m.events.control = "RUN"
    if m.base = "" or m.token = ""
        showSettings("Enter the bridge URL and token, or run npm run roku:setup on the Mac.")
    else
        connect()
    end if
end sub

' ------------------------------------------------------------- settings
sub loadSettings()
    sec = CreateObject("roRegistrySection", "eufy")
    m.base = sec.Read("base")
    m.token = sec.Read("token")
    m.motionPopups = sec.Read("motionPopups") <> "off"
end sub

sub saveSettings()
    sec = CreateObject("roRegistrySection", "eufy")
    sec.Write("base", m.base)
    sec.Write("token", m.token)
    if m.motionPopups then sec.Write("motionPopups", "on") else sec.Write("motionPopups", "off")
    sec.Flush()
end sub

function normalizeUrl(u as string) as string
    u = u.Trim()
    while Right(u, 1) = "/"
        u = Left(u, Len(u) - 1)
    end while
    if u = "" then return ""
    if Instr(1, u, "://") = 0 then u = "http://" + u
    ' A bare address gets the bridge's port.
    hostPart = Mid(u, Instr(1, u, "://") + 3)
    if Instr(1, hostPart, ":") = 0 then u = u + ":8124"
    return u
end function

sub showSettings(message as string)
    stopViewer()
    hidePopup()
    m.home.visible = false
    m.settings.visible = true
    m.top.findNode("settingsMsg").text = message
    fillSettings()
    m.settingsList.setFocus(true)
end sub

sub fillSettings()
    base = m.base
    if base = "" then base = "(not set)"
    token = "(not set)"
    if m.token <> "" then token = Left(m.token, 4) + "…"
    motion = "Off"
    if m.motionPopups then motion = "On"
    items = ["Bridge URL:  " + base, "Bridge token:  " + token, "Motion pop-ups:  " + motion, "Save & connect", "Back"]
    content = CreateObject("roSGNode", "ContentNode")
    for each t in items
        c = content.createChild("ContentNode")
        c.title = t
    end for
    focused = m.settingsList.itemFocused
    m.settingsList.content = content
    if focused > 0 then m.settingsList.jumpToItem = focused
end sub

sub onSettingSelected()
    i = m.settingsList.itemSelected
    if i = 0
        askText("Bridge URL", "For example 192.168.1.20:8124", m.base, "url")
    else if i = 1
        askText("Bridge token", "Shown on the bridge's status page on the Mac", m.token, "token")
    else if i = 2
        m.motionPopups = not m.motionPopups
        fillSettings()
    else if i = 3
        if m.base = "" or m.token = ""
            m.top.findNode("settingsMsg").text = "The bridge URL and the token are both needed."
            return
        end if
        saveSettings()
        showHome()
        connect()
    else
        if m.base <> "" and m.token <> "" then showHome()
    end if
end sub

sub askText(title as string, help as string, value as string, which as string)
    d = CreateObject("roSGNode", "StandardKeyboardDialog")
    if d = invalid then d = CreateObject("roSGNode", "KeyboardDialog")
    d.title = title
    if d.hasField("message") then d.message = [help]
    d.buttons = ["OK", "Cancel"]
    d.text = value
    d.addField("which", "string", false)
    d.which = which
    d.observeField("buttonSelected", "onTextDone")
    m.dialogOpen = true
    m.top.dialog = d
end sub

sub onTextDone(ev as object)
    d = ev.getRoSGNode()
    if d.buttonSelected = 0
        if d.which = "url" then m.base = normalizeUrl(d.text) else m.token = d.text.Trim()
    end if
    d.close = true
    m.dialogOpen = false
    fillSettings()
    m.settingsList.setFocus(true)
end sub

' ------------------------------------------------------------- bridge
sub connect()
    if m.base = "" or m.token = "" then return
    m.status.text = "Connecting to the bridge…"
    m.events.token = m.token
    m.events.base = m.base
    m.camerasTask.url = m.base + "/api/cameras?token=" + urlEscape(m.token)
    m.camerasTask.control = "RUN"
end sub

sub onCameras()
    t = m.camerasTask
    data = invalid
    if t.status = 200 then data = ParseJson(t.response)
    if type(data) <> "roArray"
        if t.status = 401
            showSettings("The bridge refused the token. Check it on the bridge's status page.")
            return
        end if
        m.status.text = "Can't reach the bridge at " + m.base
        if m.cameras.Count() = 0 then m.empty.text = "Can't reach the bridge at " + m.base + Chr(10) + "Is the Mac on? Retrying…"
        m.top.findNode("reconnectTimer").control = "start"
        return
    end if
    m.cameras = data
    m.empty.text = ""
    if data.Count() = 0 then m.empty.text = "The bridge has no cameras yet."
    content = CreateObject("roSGNode", "ContentNode")
    for each cam in data
        c = content.createChild("ContentNode")
        c.title = cam.name
        c.HDPosterUrl = m.base + cam.picture + "&t=" + now().ToStr()
        c.addFields({ camId: cam.id, online: cam.online = true, doorbell: cam.doorbell = true })
    end for
    focused = m.grid.itemFocused
    m.grid.content = content
    if focused > 0 and focused < data.Count() then m.grid.jumpToItem = focused
    m.status.text = "Connected · " + data.Count().ToStr() + " cameras"
    m.top.findNode("picTimer").control = "start"
    if m.home.visible and not m.viewer.visible then m.grid.setFocus(true)
    if m.pendingCamera <> ""
        idx = cameraIndex(m.pendingCamera)
        m.pendingCamera = ""
        if idx >= 0 then openViewer(idx)
    end if
end sub

sub onEventsConnected()
    if not m.events.connected and m.cameras.Count() > 0 then m.status.text = "Lost the bridge, reconnecting…"
    if m.events.connected and m.cameras.Count() > 0 then m.status.text = "Connected · " + m.cameras.Count().ToStr() + " cameras"
end sub

sub refreshPictures()
    if m.grid.content = invalid or not m.home.visible then return
    stamp = now().ToStr()
    for i = 0 to m.grid.content.getChildCount() - 1
        if i < m.cameras.Count()
            m.grid.content.getChild(i).HDPosterUrl = m.base + m.cameras[i].picture + "&t=" + stamp
        end if
    end for
end sub

sub onBridgeEvent()
    ev = m.events.event
    if ev = invalid or ev.state <> "on" then return
    if ev.kind = "ring"
        showPopup(ev.camera, "Doorbell", true)
    else if m.motionPopups and (ev.kind = "motion" or ev.kind = "person")
        showPopup(ev.camera, ev.label, false)
    end if
end sub

' Write a line to the bridge's log, so video problems on the Roku show there.
sub bridgeLog(text as string)
    if m.base = "" then return
    t = CreateObject("roSGNode", "ApiTask")
    t.url = m.base + "/api/app_log?token=" + urlEscape(m.token)
    t.method = "POST"
    t.body = "roku: " + text
    t.observeField("done", "onLogDone")
    m.logTasks.push(t)
    t.control = "RUN"
end sub

sub onLogDone(ev as object)
    t = ev.getRoSGNode()
    for i = m.logTasks.Count() - 1 to 0 step -1
        if m.logTasks[i].isSameNode(t) then m.logTasks.Delete(i)
    end for
end sub

' ------------------------------------------------------- launch / links
sub onLaunchArgs()
    handleArgs(m.top.launchArgs)
end sub

sub onInputArgs()
    handleArgs(m.top.inputArgs)
end sub

sub handleArgs(a as object)
    if a = invalid then return
    if a.bridgeUrl <> invalid and a.token <> invalid and a.bridgeUrl <> "" and a.token <> ""
        m.base = normalizeUrl(a.bridgeUrl)
        m.token = a.token
        saveSettings()
        showHome()
        connect()
    end if
    if a.contentId <> invalid and Left(a.contentId, 7) = "camera."
        idx = cameraIndex(a.contentId)
        if idx >= 0
            openViewer(idx)
        else
            m.pendingCamera = a.contentId   ' opened once the cameras load
        end if
    end if
end sub

' -------------------------------------------------------------- screens
sub showHome()
    m.settings.visible = false
    m.home.visible = true
    m.grid.setFocus(true)
end sub

function cameraIndex(id as string) as integer
    for i = 0 to m.cameras.Count() - 1
        if m.cameras[i].id = id then return i
    end for
    return -1
end function

sub onGridSelected()
    openViewer(m.grid.itemSelected)
end sub

' ------------------------------------------------------------- full screen
sub openViewer(i as integer)
    if i < 0 or i >= m.cameras.Count() then return
    hidePopup()
    cam = m.cameras[i]
    m.viewerIndex = i
    m.settings.visible = false
    m.home.visible = false
    m.viewer.visible = true
    m.viewer.setFocus(true)
    viewerTitle()
    m.video.control = "stop"
    if not cam.online
        m.top.findNode("viewerMsg").text = "Camera offline"
        return
    end if
    m.viewerTries = 0
    m.viewerOpened = m.clock.TotalMilliseconds()
    playViewer()
end sub

' The camera's name, and "Sound off" while muted (OK toggles it).
sub viewerTitle()
    if m.viewerIndex < 0 then return
    t = m.cameras[m.viewerIndex].name
    if m.video.mute then t = t + "  ·  Sound off"
    m.top.findNode("viewerName").text = t
end sub

sub playViewer()
    cam = m.cameras[m.viewerIndex]
    c = CreateObject("roSGNode", "ContentNode")
    c.url = m.base + cam.hls
    c.streamFormat = "hls"
    c.live = true
    c.title = cam.name
    m.video.content = c
    m.top.findNode("viewerMsg").text = "Waiting for the camera…"
    m.video.control = "play"
end sub

sub onVideoState()
    if not m.viewer.visible then return
    st = m.video.state
    msg = m.top.findNode("viewerMsg")
    if st = "playing"
        msg.text = ""
    else if st = "error" or st = "finished"
        cam = m.cameras[m.viewerIndex]
        detail = m.video.errorMsg
        if st = "finished" then detail = "stream ended"
        bridgeLog("full screen " + cam.name + ": " + detail + " (" + m.video.errorCode.ToStr() + ")")
        ' A doorbell can take ~20 s to send its first picture: try again.
        if m.viewerTries < 3
            m.viewerTries = m.viewerTries + 1
            msg.text = "Still waiting for the camera…"
            m.top.findNode("retryTimer").control = "start"
        else
            msg.text = "No video from " + cam.name + Chr(10) + detail
        end if
    end if
end sub

sub retryVideo()
    if m.viewer.visible and m.viewerIndex >= 0 then playViewer()
end sub

sub stopViewer()
    m.video.control = "stop"
    m.viewer.visible = false
end sub

sub closeViewer()
    stopViewer()
    m.home.visible = true
    m.grid.setFocus(true)
    if m.viewerIndex >= 0 then m.grid.jumpToItem = m.viewerIndex
end sub

' ---------------------------------------------------------------- pop-up
' A ring shows the doorbell live in a corner; motion shows its picture.
' The countdown starts once the video plays (waiting at most 45 s).
sub showPopup(camId as string, reason as string, live as boolean)
    i = cameraIndex(camId)
    if i < 0 then return
    cam = m.cameras[i]
    if m.viewer.visible
        if m.viewerIndex = i then return      ' already watching it
        live = false                          ' one video at a time
    end if
    if m.settings.visible then return
    if m.pop <> invalid and m.pop.camId = camId
        if not m.pop.waiting then m.pop.ends = now() + 30
        m.top.findNode("popupReason").text = reason
        return
    end if
    hidePopup()
    if not cam.online then live = false

    ' The Video Doorbell Dual's picture is tall (two cameras stacked).
    tall = cam.tall = true
    w = 640
    h = 360
    if tall
        w = 400
        h = 574
    end if
    x = 1920 - w - 60
    y = 60
    m.top.findNode("popupFrame").translation = [x - 12, y - 12]
    m.top.findNode("popupFrame").width = w + 24
    m.top.findNode("popupFrame").height = h + 132
    for each id in ["popupStage", "popupVideo", "popupPic"]
        n = m.top.findNode(id)
        n.translation = [x, y]
        n.width = w
        n.height = h
    end for
    m.top.findNode("popupMsg").translation = [x, y + h - 40]
    m.top.findNode("popupMsg").width = w
    m.top.findNode("popupName").translation = [x, y + h + 10]
    m.top.findNode("popupName").text = cam.name
    m.top.findNode("popupReason").translation = [x, y + h + 50]
    m.top.findNode("popupReason").text = reason
    m.top.findNode("popupCount").translation = [x + w - 200, y + h + 10]
    m.top.findNode("popupCount").width = 200
    m.top.findNode("popupHint").translation = [x, y + h + 82]

    m.pop = { camId: camId, name: cam.name, live: live, waiting: live, opened: m.clock.TotalMilliseconds() }
    if live
        m.pop.ends = now() + 45
        c = CreateObject("roSGNode", "ContentNode")
        c.url = m.base + cam.hls
        c.streamFormat = "hls"
        c.live = true
        m.popupVideo.content = c
        m.popupVideo.mute = true          ' the pop-up stays silent; OK opens full screen with sound
        m.popupVideo.visible = true
        m.popupPic.visible = false
        m.top.findNode("popupMsg").text = "Waiting for the camera…"
        m.popupVideo.control = "play"
    else
        m.pop.ends = now() + 20
        m.popupVideo.visible = false
        m.popupPic.uri = m.base + cam.picture + "&t=" + now().ToStr()
        m.popupPic.visible = true
        m.top.findNode("popupMsg").text = ""
    end if
    m.popup.visible = true
    ' Take OK and Back (the grid would open the focused tile instead).
    if not m.viewer.visible then m.popup.setFocus(true)
    m.top.findNode("popupTimer").control = "start"
    popupTick()
end sub

sub onPopupVideoState()
    if m.pop = invalid or not m.pop.live then return
    st = m.popupVideo.state
    if st = "playing" and m.pop.waiting
        m.pop.waiting = false
        m.pop.ends = now() + 30
        m.top.findNode("popupMsg").text = ""
        secs = Int((m.clock.TotalMilliseconds() - m.pop.opened) / 1000)
        bridgeLog("pop-up " + m.pop.name + ": video playing after " + secs.ToStr() + " s")
    else if st = "error"
        bridgeLog("pop-up " + m.pop.name + ": " + m.popupVideo.errorMsg + " (" + m.popupVideo.errorCode.ToStr() + ")")
        ' Still waiting for the doorbell's first picture: try again.
        if m.pop.waiting and now() < m.pop.ends - 3 then m.popupVideo.control = "play"
    end if
end sub

sub popupTick()
    if m.pop = invalid then return
    remaining = m.pop.ends - now()
    if remaining < 0 then remaining = 0
    if m.pop.waiting
        m.top.findNode("popupCount").text = "Connecting…"
    else
        m.top.findNode("popupCount").text = remaining.ToStr() + "s"
    end if
    if remaining <= 0
        if m.pop.waiting then bridgeLog("pop-up " + m.pop.name + ": closed without video")
        hidePopup()
    end if
end sub

sub hidePopup()
    m.top.findNode("popupTimer").control = "stop"
    m.popupVideo.control = "stop"
    wasShown = m.popup.visible
    m.popup.visible = false
    m.pop = invalid
    if wasShown
        if m.viewer.visible
            m.viewer.setFocus(true)
        else if m.home.visible
            m.grid.setFocus(true)
        end if
    end if
end sub

' ------------------------------------------------------------------ keys
function onKeyEvent(key as string, press as boolean) as boolean
    if not press then return false
    if m.dialogOpen = true then return false

    ' The pop-up takes OK and Back wherever it shows.
    if m.pop <> invalid
        if key = "OK"
            idx = cameraIndex(m.pop.camId)
            hidePopup()
            openViewer(idx)
            return true
        else if key = "back"
            hidePopup()
            return true
        end if
    end if

    if m.viewer.visible
        n = m.cameras.Count()
        if key = "back"
            closeViewer()
        else if key = "left" and n > 0
            openViewer((m.viewerIndex - 1 + n) mod n)
        else if key = "right" and n > 0
            openViewer((m.viewerIndex + 1) mod n)
        else if key = "OK"
            m.video.mute = not m.video.mute
            viewerTitle()
        end if
        return true
    end if

    if m.settings.visible
        if key = "back" and m.base <> "" and m.token <> ""
            showHome()
            return true
        end if
        return false
    end if

    ' Grid.
    if key = "options"
        showSettings("")
        return true
    else if key = "replay"
        connect()
        return true
    end if
    return false
end function

' --------------------------------------------------------------- helpers
function now() as integer
    return CreateObject("roDateTime").AsSeconds()
end function

function urlEscape(s as string) as string
    return CreateObject("roUrlTransfer").Escape(s)
end function
