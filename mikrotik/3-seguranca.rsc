# WiFi Aqui — Mikrotik: proteção do roteador (aplicar uma vez, pelo notebook ligado à conversa)
# Hoje o firewall não protege a entrada do roteador: Winbox/SSH ficam acessíveis pela porta da internet (ether1).
# 1) Entrada pela internet: só respostas e ping. Clientes (ether3) e gerência (ether2) continuam normais.
/ip firewall filter
:if ([:len [find comment="WiFi Aqui WAN resposta"]] = 0) do={ add chain=input in-interface=ether1 connection-state=established,related action=accept place-before=0 comment="WiFi Aqui WAN resposta" }
:if ([:len [find comment="WiFi Aqui WAN ping"]] = 0) do={ add chain=input in-interface=ether1 protocol=icmp action=accept comment="WiFi Aqui WAN ping" }
:if ([:len [find comment="WiFi Aqui WAN bloqueio"]] = 0) do={ add chain=input in-interface=ether1 action=drop comment="WiFi Aqui WAN bloqueio" }
# 2) Serviços que não usamos (a API 8728 só se um dia usar MIKROTIK_HOST)
/ip service
set telnet disabled=yes
set ftp disabled=yes
set www disabled=yes
set api disabled=yes
set api-ssl disabled=yes
set winbox address=192.168.10.0/24,192.168.0.0/24
set ssh address=192.168.10.0/24,192.168.0.0/24
# 3) Sem descoberta de vizinhos nem MAC-Winbox para os clientes
/ip neighbor discovery-settings set discover-interface-list=none
:log info "WiFi Aqui: protecao do roteador aplicada"
