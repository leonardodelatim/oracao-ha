# Changelog

## 1.3.3

- Atualiza a biblioteca do WhatsApp (Baileys) da 7.0.0-rc14 para a versão estável 7.0.1, que confirma corretamente as atualizações de Status recebidas. Antes, o servidor do WhatsApp derrubava a conexão a cada ~50 minutos (erro 500).

## 1.3.2

- O áudio agora é enviado **uma vez só** aos servidores de mídia do WhatsApp e reaproveitado para todos os destinos. Antes cada grupo fazia o próprio envio do arquivo, e uma instabilidade deixava alguns grupos só com a mensagem de texto, sem o áudio ("Media upload failed on all hosts").
- O áudio sobe ao WhatsApp **antes** de qualquer mensagem de texto: se não subir, nada é enviado, e nenhum grupo fica só com o texto.
- Até 4 tentativas para subir o áudio (pausas de 30 s, 2 min e 5 min), renovando a conexão de mídia do WhatsApp a cada nova tentativa. Até 3 tentativas por destino.
- Segunda rodada automática: quem falhar recebe uma nova tentativa 15 minutos depois. O aviso de falha só sai se, mesmo assim, algum destino ficar sem o áudio.
- "Reenviar para quem falhou" não repete a mensagem de texto para quem já a recebeu; manda só o áudio.
- Falhas dos servidores de mídia do WhatsApp aparecem resumidas no log, para facilitar o diagnóstico.

## 1.3.1

- Corrige a conexão com o WhatsApp, que caía com erro 405 desde 01/12/2026: o WhatsApp passou a recusar a versão de WhatsApp Web informada pela Baileys. O add-on agora busca a versão atual direto do web.whatsapp.com e usa a da Baileys só como reserva.

## 1.3.0

- Atualiza a biblioteca do WhatsApp (Baileys) para a versão 7, com suporte ao novo formato de contatos "LID". Corrige contatos que ficavam em "Aguardando mensagem" mesmo após reenvio.
- Faz uma cópia de segurança da sessão do WhatsApp antes da primeira conexão com a nova versão.
- A nota de voz já sai com forma de onda direto no envio.

## 1.2.4

- Corrige mensagens presas em "Aguardando mensagem": o add-on guarda as mensagens enviadas nos últimos 3 dias e as reenvia quando o celular de quem recebe pede.
- Novo "Reenviar para destinos escolhidos" no painel.

## 1.2.3

- A conversão do áudio não trava mais o add-on (antes derrubava a conexão do WhatsApp no primeiro envio).
- Se um envio falhar, tenta de novo automaticamente, sem repetir o que já chegou.
- Novo botão "Reenviar para quem falhou" no painel.

## 1.2.2

- Corrige áudio que não abria no iPhone: a nota de voz agora vai com forma de onda e duração, que o WhatsApp do iPhone exige.

## 1.2.1
- Se o áudio passar do limite de tamanho do WhatsApp, a qualidade é reduzida automaticamente antes de enviar.
- Qualquer falha de envio gera um aviso no seu WhatsApp, com o motivo de cada destino.
- Painel: não mostra mais "não chegou" no dia em que o add-on foi ligado depois do limite.

## 1.2.0
- Envio agendado: todo dia às 03:00 (configurável), em vez de enviar assim que o áudio chega.
- Confere se o áudio é do dia certo: áudios postados a partir das 15:00 contam como a oração do dia seguinte.
- Se até as 06:00 o áudio do dia não chegou, você recebe um aviso no seu WhatsApp; se ele chegar até as 12:00, é enviado e você é avisado.
- A mensagem do dia segue o dia da oração (inclusive no teste).

## 1.1.1
- Ajusta os textos padrão de sexta-feira e sábado.

## 1.1.0
- Mensagem do dia: um texto diferente para cada dia da semana, enviado antes do áudio.
- O áudio agora vai como nota de voz (convertido para o formato do WhatsApp).
- Corrige números brasileiros registrados no WhatsApp sem o 9: o endereço certo é consultado antes de enviar.
- O botão "Testar (só para mim)" funciona mesmo sem destinos cadastrados.

## 1.0.0
- Primeira versão.
