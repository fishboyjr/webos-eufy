sub init()
    m.top.functionName = "loop"
end sub

sub loop()
    since = invalid
    base = ""
    while true
        if m.top.base <> base
            base = m.top.base
            since = invalid
        end if
        if base = ""
            sleep(1000)
        else
            url = base + "/api/events?timeout=25&token=" + urlEscape(m.top.token)
            if since <> invalid then url = url + "&since=" + since.ToStr()
            res = request(url, 35000)
            if res = invalid
                m.top.connected = false
                sleep(3000)
            else
                m.top.connected = true
                ' A bridge restart starts the count again: take its number.
                if since <> invalid and res.seq < since then since = invalid
                if since <> invalid and type(res.events) = "roArray"
                    for each ev in res.events
                        m.top.event = ev
                    end for
                end if
                since = res.seq
            end if
        end if
    end while
end sub

function request(url as string, timeoutMs as integer) as dynamic
    xfer = CreateObject("roUrlTransfer")
    port = CreateObject("roMessagePort")
    xfer.SetMessagePort(port)
    xfer.SetUrl(url)
    if not xfer.AsyncGetToString() then return invalid
    msg = wait(timeoutMs, port)
    if type(msg) <> "roUrlEvent"
        xfer.AsyncCancel()
        return invalid
    end if
    if msg.GetResponseCode() <> 200 then return invalid
    data = ParseJson(msg.GetString())
    if type(data) <> "roAssociativeArray" then return invalid
    return data
end function

function urlEscape(s as string) as string
    return CreateObject("roUrlTransfer").Escape(s)
end function
