sub init()
    m.front = m.top.findNode("picA")
    m.back = m.top.findNode("picB")
    m.front.observeField("loadStatus", "onLoaded")
    m.back.observeField("loadStatus", "onLoaded")
    m.content = invalid
end sub

sub onContent()
    c = m.top.itemContent
    if c = invalid then return
    if m.content = invalid or not m.content.isSameNode(c)
        if m.content <> invalid then m.content.unobserveField("HDPosterUrl")
        m.content = c
        c.observeField("HDPosterUrl", "onPicture")
        m.front.uri = c.HDPosterUrl
    end if
    m.top.findNode("name").text = c.title
    note = ""
    if c.doorbell then note = "Doorbell"
    m.top.findNode("note").text = note
    m.top.findNode("offline").visible = not c.online
end sub

' A new picture URL: load it behind the current one.
sub onPicture()
    if m.content = invalid then return
    m.back.uri = m.content.HDPosterUrl
end sub

sub onLoaded(ev as object)
    p = ev.getRoSGNode()
    if ev.getData() <> "ready" or p.isSameNode(m.front) then return
    p.visible = true
    m.front.visible = false
    m.back = m.front
    m.front = p
end sub

sub onFocus()
    m.top.findNode("frame").opacity = m.top.focusPercent
end sub
