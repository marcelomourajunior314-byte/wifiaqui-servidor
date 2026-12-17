# Estado em 17/12/2026
## Funciona (testado com compras reais)
- Fluxo InfinitePay completo: portal -> pagar -> webhook/retorno -> acesso criado por MAC com o tempo do plano -> corte exato; cronômetro só conta depois da liberação.
- Sincronização do Mikrotik a cada 5s; planos do admin valem na hora; Telegram com nome, celular, MAC e IP.
- Vendas agora ficam no Durable Object (atômico); o Gist é cópia de segurança e migra sozinho.
## Novo, falta ligar
- Pix próprio (Mercado Pago) dentro do portal, sem checkout externo e sem código por SMS. Para ligar: criar o segredo MERCADOPAGO_TOKEN (Access Token de produção) no Cloudflare (wifiaqui-api). Sem o segredo, o botão Pix não aparece.
- mikrotik/3-seguranca.rsc: protege a entrada do roteador (aplicar uma vez com o notebook ligado).
## Não resolvido
- iPhone não deixa forçar o Safari a partir da janela do Wi-Fi; o Pix próprio é a saída (cola o código no app do banco, sem SMS).
## Atenção
- Plano residencial da Starlink: confirmar se permite revender Wi-Fi / mudar de endereço.
