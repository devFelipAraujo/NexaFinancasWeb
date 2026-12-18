# NexaFinanças Web

Aplicação web React + TypeScript para acompanhar e atualizar, diretamente no navegador, os dados da planilha Google “Finanças do Felipe”. O Google Sheets continua sendo a fonte única de verdade; a aplicação não possui backend nem banco de dados.

## Vontades, alertas e sincronização

- Cada sincronização faz um `values:batchGet` com Resumo, Entradas, Saídas, Vontades, Meses, Abastecimentos e Cartão. O intervalo padrão é 30 segundos (configurável, mínimo de 15); a leitura automática pausa em segundo plano e erros 429 ativam backoff exponencial.
- Vontades novas são gravadas na primeira linha vazia entre 2 e 101, nunca com `append`. As colunas de fórmula G/H são preservadas. Ao aprovar, a vontade migra para Saídas; pagamento no cartão fica como não pago, enquanto pagamento à vista reduz o saldo do Santander.
- Notificações do navegador são opcionais. Sem permissão, os alertas aparecem dentro da página. Notificações web funcionam somente com a aba aberta; para avisos com tudo fechado, use o app mobile.
- Preferências e marcadores de deduplicação são locais ao navegador. O token Google fica somente em memória; dados financeiros não são gravados no `localStorage`.

## Consultar e registrar lançamentos

Em **Lançamentos**, consulte entradas e saídas no histórico. Selecione um registro para ver seus detalhes e, nessa tela, editar ou excluir. Use **Novo lançamento** para abrir separadamente o formulário de entrada ou saída. As alterações são gravadas nas colunas A:G da linha selecionada; a coluna H (mês automático) não é alterada. O saldo real é ajustado conforme a diferença entre os valores recebidos/pagos antes e depois da alteração. Compras vinculadas ao cartão mantêm todas as parcelas sincronizadas e só podem ser pagas pela tela Cartão.

## Cartão

A tela **Cartão** consulta a aba Cartão e mostra as parcelas por mês/status, limite e datas calculadas pelo Resumo. Compras novas criam Saídas pendentes e uma linha por parcela na aba Cartão; parcelas futuras não reduzem o saldo. Ao pagar uma fatura, confirme a lista e o total: o app marca as Saídas correspondentes como pagas, muda o status das parcelas e desconta o saldo uma vez, sem criar outra saída. A coluna Fatura do cartão (a pagar) é ajustada somente nessa ação. As fórmulas G, I e J e a coluna H automática de Saídas são preservadas.

## Abastecimentos

Abra **Abastecimentos** para consultar os registros da aba de mesmo nome e cadastrar um abastecimento. A aplicação grava os dados nas colunas A:D, F:G e K, preservando as fórmulas em E, H:J, e cria o gasto correspondente em **Saídas** como Transporte. Pagamentos no cartão ficam como não pagos e não reduzem o saldo; Pix, débito, dinheiro e transferência reduzem o saldo do Santander. A lista e os indicadores usam os valores calculados pela planilha após a sincronização.

## Rodar localmente

Requisitos: Node.js 20.19+ ou 22.12+ e npm.

```powershell
npm install
npm run dev
```

Abra `http://localhost:5173`. O Client ID e o ID da planilha estão centralizados em [`src/config.ts`](./src/config.ts).

## Configuração do Google

1. No Google Cloud Console, abra o projeto `nexafinancas-517913` e confirme que a **Google Sheets API** está ativada.
2. Em **APIs e serviços → Credenciais**, edite o cliente OAuth do tipo **Aplicativo da Web**.
3. Em **Origens JavaScript autorizadas**, adicione:
   - `http://localhost:5173` para desenvolvimento;
   - `https://SEU-USUARIO.github.io` para produção no GitHub Pages.
4. Entre no app com a conta Google que tem acesso à planilha. O OAuth solicitará o escopo `https://www.googleapis.com/auth/spreadsheets`.

O acesso usa Google Identity Services e chamadas diretas do navegador para a Sheets API. O token permanece apenas em memória; não há backend, banco de dados, client secret, chave de API ou conta de serviço.

## GitHub Pages

O caminho base do Vite está configurado em `vite.config.ts` como `/NexaFinancasWeb/`, correspondente ao repositório atual. Se o nome do repositório mudar, ajuste esse valor. O workflow `.github/workflows/deploy.yml` já faz build e deploy a cada push em `main`. Para publicar:

1. Crie um repositório público no GitHub com o nome desejado e envie os arquivos desta aplicação para a branch principal (`main`).
2. Na configuração do cliente OAuth, adicione também a origem `https://SEU-USUARIO.github.io` (sem o nome do repositório no final).
3. Abra **Settings → Pages** no GitHub e selecione **GitHub Actions** como fonte de publicação.
4. A URL do site será `https://SEU-USUARIO.github.io/NOME-DO-REPOSITORIO/`.

## Testes e build

```powershell
npm test
npm run build
```
