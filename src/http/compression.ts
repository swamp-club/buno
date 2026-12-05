/**
 * `Deno.serve({ automaticCompression })`.
 *
 * Measured on Deno 2.9.8 (and serve_test.ts): compression is off unless the
 * option is `true`, or the option is left out and
 * `DENO_SERVE_AUTOMATIC_COMPRESSION` is `1` or `true` (any case). A response
 * is compressed when the request accepts `br` or `gzip`, the response has a
 * body, a compressible `content-type` (Deno's fixed list, below), and no
 * `content-encoding`, `content-range` or `cache-control: no-transform`.
 * `Accept-Encoding` tokens are matched exactly (case-sensitive; `*` and
 * `deflate` count for nothing); the highest `q` wins, `q=0` refuses, and ties
 * go to `br`, then `gzip`, then `identity` (which means no compression). The
 * compressed response drops `content-length`, gets `content-encoding` and
 * `vary: Accept-Encoding`, and a strong `etag` becomes weak. Over HTTP/1.1 the
 * body is streamed chunked, as in Deno; over HTTP/2 Deno also sends the
 * compressed `content-length` and buno does not.
 *
 * Known differences: Deno leaves a body of known length under 64 bytes
 * uncompressed. A Bun `Response` does not expose its body's length without
 * reading it, so buno compresses those too (clients decode them as usual).
 * And Bun keeps the `text/plain;charset=utf-8` a string body implies off
 * `response.headers` (it adds the header when it sends the string), so a
 * string body is compressed only with an explicit `content-type`; Deno
 * compresses it either way.
 */

/**
 * Deno 2.9.8's compressible content types (probed against Deno with every
 * type in mime-db 1.52; Deno's own list is an older mime-db snapshot, typo
 * `text/calender` included), by top-level type.
 */
const COMPRESSIBLE_BY_TYPE: Readonly<Record<string, string>> = {
  application: `
    3gpdash-qoe-report+xml 3gpp-ims+xml 3gpphal+json 3gpphalforms+json activity+json alto-costmap+json
    alto-costmapfilter+json alto-directory+json alto-endpointcost+json alto-endpointcostparams+json
    alto-endpointprop+json alto-endpointpropparams+json alto-error+json alto-networkmap+json
    alto-networkmapfilter+json alto-updatestreamcontrol+json alto-updatestreamparams+json atom+xml atomcat+xml
    atomdeleted+xml atomsvc+xml atsc-dwd+xml atsc-held+xml atsc-rdt+json atsc-rsat+xml auth-policy+xml beep+xml
    calendar+json calendar+xml captive+json ccmp+xml ccxml+xml cdfx+xml cea-2018+xml cellml+xml clue+xml
    clue_info+xml cnrp+xml coap-group+json conference-info+xml cpl+xml csta+xml cstadata+xml csvm+json dart
    dash+xml davmount+xml dialog-info+xml dicom+json dicom+xml dns+json docbook+xml dskpp+xml dssc+xml
    ecmascript elm+json elm+xml emergencycalldata.cap+xml emergencycalldata.comment+xml
    emergencycalldata.control+xml emergencycalldata.deviceinfo+xml emergencycalldata.providerinfo+xml
    emergencycalldata.serviceinfo+xml emergencycalldata.subscriberinfo+xml emergencycalldata.veds+xml emma+xml
    emotionml+xml epp+xml expect-ct-report+json fdt+xml fhir+json fhir+xml fido.trusted-apps+json
    framework-attributes+xml geo+json geoxacml+xml gml+xml gpx+xml held+xml ibe-key-request+xml
    ibe-pkg-reply+xml im-iscomposing+xml inkml+xml its+xml javascript jf2feed+json jose+json jrd+json
    jscalendar+json json json-patch+json jsonml+json jwk+json jwk-set+json kpml-request+xml kpml-response+xml
    ld+json lgr+xml load-control+xml lost+xml lostsync+xml mads+xml manifest+json marcxml+xml mathml+xml
    mathml-content+xml mathml-presentation+xml mbms-associated-procedure-description+xml mbms-deregister+xml
    mbms-envelope+xml mbms-msk+xml mbms-msk-response+xml mbms-protection-description+xml
    mbms-reception-report+xml mbms-register+xml mbms-register-response+xml mbms-schedule+xml
    mbms-user-service-description+xml media-policy-dataset+xml media_control+xml mediaservercontrol+xml
    merge-patch+json metalink+xml metalink4+xml mets+xml mmt-aei+xml mmt-usd+xml mods+xml mrb-consumer+xml
    mrb-publish+xml msc-ivr+xml msc-mixer+xml mud+json nlsml+xml odm+xml oebps-package+xml omdoc+xml
    opc-nodeset+xml p2p-overlay+xml patch-ops-error+xml pidf+xml pidf-diff+xml pls+xml poc-settings+xml
    postscript ppsp-tracker+json problem+json problem+xml provenance+xml prs.xsf+xml pskc+xml pvd+json raml+yaml
    rdap+json rdf+xml reginfo+xml reputon+json resource-lists+xml resource-lists-diff+xml rfc+xml rlmi+xml
    rls-services+xml route-apd+xml route-s-tsid+xml route-usd+xml rsd+xml rss+xml rtf samlassertion+xml
    samlmetadata+xml sarif+json sarif-external-properties+json sbml+xml scaip+xml scim+json senml+json senml+xml
    senml-etch+json sensml+json sensml+xml sep+xml shf+xml simple-filter+xml smil+xml soap+xml
    sparql-results+xml spirits-event+xml srgs+xml sru+xml ssdl+xml ssml+xml stix+json swid+xml tar taxii+json
    td+json tei+xml thraud+xml tlsrpt+json toml ttml+xml urc-grpsheet+xml urc-ressheet+xml urc-targetdesc+xml
    urc-uisocketdesc+xml vcard+json vcard+xml vnd.1000minds.decision-model+xml vnd.3gpp-prose+xml
    vnd.3gpp-prose-pc3ch+xml vnd.3gpp.access-transfer-events+xml vnd.3gpp.bsf+xml vnd.3gpp.gmop+xml
    vnd.3gpp.mcdata-affiliation-command+xml vnd.3gpp.mcdata-info+xml vnd.3gpp.mcdata-service-config+xml
    vnd.3gpp.mcdata-ue-config+xml vnd.3gpp.mcdata-user-profile+xml vnd.3gpp.mcptt-affiliation-command+xml
    vnd.3gpp.mcptt-floor-request+xml vnd.3gpp.mcptt-info+xml vnd.3gpp.mcptt-location-info+xml
    vnd.3gpp.mcptt-mbms-usage-info+xml vnd.3gpp.mcptt-service-config+xml vnd.3gpp.mcptt-signed+xml
    vnd.3gpp.mcptt-ue-config+xml vnd.3gpp.mcptt-ue-init-config+xml vnd.3gpp.mcptt-user-profile+xml
    vnd.3gpp.mcvideo-affiliation-command+xml vnd.3gpp.mcvideo-affiliation-info+xml vnd.3gpp.mcvideo-info+xml
    vnd.3gpp.mcvideo-location-info+xml vnd.3gpp.mcvideo-mbms-usage-info+xml vnd.3gpp.mcvideo-service-config+xml
    vnd.3gpp.mcvideo-transmission-request+xml vnd.3gpp.mcvideo-ue-config+xml vnd.3gpp.mcvideo-user-profile+xml
    vnd.3gpp.mid-call+xml vnd.3gpp.sms+xml vnd.3gpp.srvcc-ext+xml vnd.3gpp.srvcc-info+xml
    vnd.3gpp.state-and-event-info+xml vnd.3gpp.ussd+xml vnd.3gpp2.bcmcsinfo+xml vnd.adobe.xdp+xml
    vnd.amadeus+json vnd.amundsen.maze+xml vnd.api+json vnd.aplextor.warrp+json vnd.apothekende.reservation+json
    vnd.apple.installer+xml vnd.artisan+json vnd.avalon+json vnd.avistar+xml vnd.balsamiq.bmml+xml
    vnd.bbf.usp.msg+json vnd.bekitzur-stech+json vnd.biopax.rdf+xml vnd.byu.uapi+json vnd.capasystems-pg+json
    vnd.chemdraw+xml vnd.citationstyles.style+xml vnd.collection+json vnd.collection.doc+json
    vnd.collection.next+json vnd.coreos.ignition+json vnd.criticaltools.wbs+xml vnd.cryptii.pipe+json
    vnd.ctct.ws+xml vnd.cyan.dean.root+xml vnd.cyclonedx+json vnd.cyclonedx+xml vnd.dart vnd.datapackage+json
    vnd.dataresource+json vnd.dece.ttml+xml vnd.dm.delegation+xml vnd.document+json vnd.drive+json
    vnd.dvb.dvbisl+xml vnd.dvb.notif-aggregate-root+xml vnd.dvb.notif-container+xml vnd.dvb.notif-generic+xml
    vnd.dvb.notif-ia-msglist+xml vnd.dvb.notif-ia-registration-request+xml
    vnd.dvb.notif-ia-registration-response+xml vnd.dvb.notif-init+xml vnd.emclient.accessrequest+xml
    vnd.eprints.data+xml vnd.eszigno3+xml vnd.etsi.aoc+xml vnd.etsi.cug+xml vnd.etsi.iptvcommand+xml
    vnd.etsi.iptvdiscovery+xml vnd.etsi.iptvprofile+xml vnd.etsi.iptvsad-bc+xml vnd.etsi.iptvsad-cod+xml
    vnd.etsi.iptvsad-npvr+xml vnd.etsi.iptvservice+xml vnd.etsi.iptvsync+xml vnd.etsi.iptvueprofile+xml
    vnd.etsi.mcid+xml vnd.etsi.overload-control-policy-dataset+xml vnd.etsi.pstn+xml vnd.etsi.sci+xml
    vnd.etsi.simservs+xml vnd.etsi.tsl+xml vnd.fujifilm.fb.jfi+xml vnd.futoin+json vnd.gentics.grd+json
    vnd.geo+json vnd.geocube+xml vnd.google-earth.kml+xml vnd.gov.sk.e-form+xml vnd.gov.sk.xmldatacontainer+xml
    vnd.hal+json vnd.hal+xml vnd.handheld-entertainment+xml vnd.hc+json vnd.heroku+json vnd.hyper+json
    vnd.hyper-item+json vnd.hyperdrive+json vnd.ims.lis.v2.result+json vnd.ims.lti.v2.toolconsumerprofile+json
    vnd.ims.lti.v2.toolproxy+json vnd.ims.lti.v2.toolproxy.id+json vnd.ims.lti.v2.toolsettings+json
    vnd.ims.lti.v2.toolsettings.simple+json vnd.informedcontrol.rms+xml vnd.infotech.project+xml
    vnd.iptc.g2.catalogitem+xml vnd.iptc.g2.conceptitem+xml vnd.iptc.g2.knowledgeitem+xml
    vnd.iptc.g2.newsitem+xml vnd.iptc.g2.newsmessage+xml vnd.iptc.g2.packageitem+xml
    vnd.iptc.g2.planningitem+xml vnd.irepository.package+xml vnd.las.las+json vnd.las.las+xml vnd.leap+json
    vnd.liberty-request+xml vnd.llamagraphics.life-balance.exchange+xml vnd.marlin.drm.actiontoken+xml
    vnd.marlin.drm.conftoken+xml vnd.marlin.drm.license+xml vnd.mason+json vnd.micro+json vnd.miele+json
    vnd.mozilla.xul+xml vnd.ms-fontobject vnd.ms-office.activex+xml vnd.ms-opentype
    vnd.ms-playready.initiator+xml vnd.ms-printdevicecapabilities+xml vnd.ms-printing.printticket+xml
    vnd.ms-printschematicket+xml vnd.nearst.inv+json vnd.nokia.conml+xml vnd.nokia.iptv.config+xml
    vnd.nokia.landmark+xml vnd.nokia.landmarkcollection+xml vnd.nokia.n-gage.ac+xml vnd.nokia.pcd+xml
    vnd.oci.image.manifest.v1+json vnd.oftn.l10n+json vnd.oipf.contentaccessdownload+xml
    vnd.oipf.contentaccessstreaming+xml vnd.oipf.dae.svg+xml vnd.oipf.dae.xhtml+xml
    vnd.oipf.mippvcontrolmessage+xml vnd.oipf.spdiscovery+xml vnd.oipf.spdlist+xml vnd.oipf.ueprofile+xml
    vnd.oipf.userprofile+xml vnd.oma.bcast.associated-procedure-parameter+xml vnd.oma.bcast.drm-trigger+xml
    vnd.oma.bcast.imd+xml vnd.oma.bcast.notification+xml vnd.oma.bcast.sgdd+xml
    vnd.oma.bcast.smartcard-trigger+xml vnd.oma.bcast.sprov+xml vnd.oma.cab-address-book+xml
    vnd.oma.cab-feature-handler+xml vnd.oma.cab-pcc+xml vnd.oma.cab-subs-invite+xml vnd.oma.cab-user-prefs+xml
    vnd.oma.dd2+xml vnd.oma.drm.risd+xml vnd.oma.group-usage-list+xml vnd.oma.lwm2m+json vnd.oma.pal+xml
    vnd.oma.poc.detailed-progress-report+xml vnd.oma.poc.final-report+xml vnd.oma.poc.groups+xml
    vnd.oma.poc.invocation-descriptor+xml vnd.oma.poc.optimized-progress-report+xml vnd.oma.scidm.messages+xml
    vnd.oma.xcap-directory+xml vnd.omads-email+xml vnd.omads-file+xml vnd.omads-folder+xml vnd.openblox.game+xml
    vnd.openstreetmap.data+xml vnd.openxmlformats-officedocument.custom-properties+xml
    vnd.openxmlformats-officedocument.customxmlproperties+xml vnd.openxmlformats-officedocument.drawing+xml
    vnd.openxmlformats-officedocument.drawingml.chart+xml
    vnd.openxmlformats-officedocument.drawingml.chartshapes+xml
    vnd.openxmlformats-officedocument.drawingml.diagramcolors+xml
    vnd.openxmlformats-officedocument.drawingml.diagramdata+xml
    vnd.openxmlformats-officedocument.drawingml.diagramlayout+xml
    vnd.openxmlformats-officedocument.drawingml.diagramstyle+xml
    vnd.openxmlformats-officedocument.extended-properties+xml
    vnd.openxmlformats-officedocument.presentationml.commentauthors+xml
    vnd.openxmlformats-officedocument.presentationml.comments+xml
    vnd.openxmlformats-officedocument.presentationml.handoutmaster+xml
    vnd.openxmlformats-officedocument.presentationml.notesmaster+xml
    vnd.openxmlformats-officedocument.presentationml.notesslide+xml
    vnd.openxmlformats-officedocument.presentationml.presentation.main+xml
    vnd.openxmlformats-officedocument.presentationml.presprops+xml
    vnd.openxmlformats-officedocument.presentationml.slide+xml
    vnd.openxmlformats-officedocument.presentationml.slidelayout+xml
    vnd.openxmlformats-officedocument.presentationml.slidemaster+xml
    vnd.openxmlformats-officedocument.presentationml.slideshow.main+xml
    vnd.openxmlformats-officedocument.presentationml.slideupdateinfo+xml
    vnd.openxmlformats-officedocument.presentationml.tablestyles+xml
    vnd.openxmlformats-officedocument.presentationml.tags+xml
    vnd.openxmlformats-officedocument.presentationml.template.main+xml
    vnd.openxmlformats-officedocument.presentationml.viewprops+xml
    vnd.openxmlformats-officedocument.spreadsheetml.calcchain+xml
    vnd.openxmlformats-officedocument.spreadsheetml.chartsheet+xml
    vnd.openxmlformats-officedocument.spreadsheetml.comments+xml
    vnd.openxmlformats-officedocument.spreadsheetml.connections+xml
    vnd.openxmlformats-officedocument.spreadsheetml.dialogsheet+xml
    vnd.openxmlformats-officedocument.spreadsheetml.externallink+xml
    vnd.openxmlformats-officedocument.spreadsheetml.pivotcachedefinition+xml
    vnd.openxmlformats-officedocument.spreadsheetml.pivotcacherecords+xml
    vnd.openxmlformats-officedocument.spreadsheetml.pivottable+xml
    vnd.openxmlformats-officedocument.spreadsheetml.querytable+xml
    vnd.openxmlformats-officedocument.spreadsheetml.revisionheaders+xml
    vnd.openxmlformats-officedocument.spreadsheetml.revisionlog+xml
    vnd.openxmlformats-officedocument.spreadsheetml.sharedstrings+xml
    vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml
    vnd.openxmlformats-officedocument.spreadsheetml.sheetmetadata+xml
    vnd.openxmlformats-officedocument.spreadsheetml.styles+xml
    vnd.openxmlformats-officedocument.spreadsheetml.table+xml
    vnd.openxmlformats-officedocument.spreadsheetml.tablesinglecells+xml
    vnd.openxmlformats-officedocument.spreadsheetml.template.main+xml
    vnd.openxmlformats-officedocument.spreadsheetml.usernames+xml
    vnd.openxmlformats-officedocument.spreadsheetml.volatiledependencies+xml
    vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml vnd.openxmlformats-officedocument.theme+xml
    vnd.openxmlformats-officedocument.themeoverride+xml
    vnd.openxmlformats-officedocument.wordprocessingml.comments+xml
    vnd.openxmlformats-officedocument.wordprocessingml.document.glossary+xml
    vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml
    vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml
    vnd.openxmlformats-officedocument.wordprocessingml.fonttable+xml
    vnd.openxmlformats-officedocument.wordprocessingml.footer+xml
    vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml
    vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml
    vnd.openxmlformats-officedocument.wordprocessingml.settings+xml
    vnd.openxmlformats-officedocument.wordprocessingml.styles+xml
    vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml
    vnd.openxmlformats-officedocument.wordprocessingml.websettings+xml
    vnd.openxmlformats-package.core-properties+xml vnd.openxmlformats-package.digital-signature-xmlsignature+xml
    vnd.openxmlformats-package.relationships+xml vnd.oracle.resource+json vnd.otps.ct-kip+xml vnd.pagerduty+json
    vnd.poc.group-advertisement+xml vnd.pwg-xhtml-print+xml vnd.radisys.moml+xml vnd.radisys.msml+xml
    vnd.radisys.msml-audit+xml vnd.radisys.msml-audit-conf+xml vnd.radisys.msml-audit-conn+xml
    vnd.radisys.msml-audit-dialog+xml vnd.radisys.msml-audit-stream+xml vnd.radisys.msml-conf+xml
    vnd.radisys.msml-dialog+xml vnd.radisys.msml-dialog-base+xml vnd.radisys.msml-dialog-fax-detect+xml
    vnd.radisys.msml-dialog-fax-sendrecv+xml vnd.radisys.msml-dialog-group+xml
    vnd.radisys.msml-dialog-speech+xml vnd.radisys.msml-dialog-transform+xml vnd.recordare.musicxml+xml
    vnd.restful+json vnd.route66.link66+xml vnd.seis+json vnd.shootproof+json vnd.shopkick+json vnd.siren+json
    vnd.software602.filler.form+xml vnd.solent.sdkm+xml vnd.sun.wadl+xml vnd.sycle+xml vnd.syncml+xml
    vnd.syncml.dm+xml vnd.syncml.dmddf+xml vnd.syncml.dmtnds+xml vnd.tableschema+json vnd.think-cell.ppttc+json
    vnd.tmd.mediaflex.api+xml vnd.uoml+xml vnd.vel+json vnd.wv.csp+xml vnd.wv.ssp+xml vnd.xacml+json vnd.xmi+xml
    vnd.yamaha.openscoreformat.osfpvg+xml vnd.zzazz.deck+xml voicexml+xml voucher-cms+json wasm watcherinfo+xml
    webpush-options+json wsdl+xml wspolicy+xml x-dtbncx+xml x-dtbook+xml x-dtbresource+xml x-httpd-php
    x-javascript x-ns-proxy-autoconfig x-sh x-tar x-virtualbox-hdd x-virtualbox-ova x-virtualbox-ovf
    x-virtualbox-vbox x-virtualbox-vdi x-virtualbox-vhd x-virtualbox-vmdk x-web-app-manifest+json
    x-www-form-urlencoded x-xliff+xml xacml+xml xaml+xml xcap-att+xml xcap-caps+xml xcap-diff+xml xcap-el+xml
    xcap-error+xml xcap-ns+xml xcon-conference-info+xml xcon-conference-info-diff+xml xenc+xml xhtml+xml
    xhtml-voice+xml xliff+xml xml xml-dtd xml-patch+xml xmpp+xml xop+xml xproc+xml xslt+xml xspf+xml xv+xml
    yang-data+json yang-data+xml yang-patch+json yang-patch+xml yin+xml
  `,
  font: "otf ttf",
  image: "bmp svg+xml vnd.adobe.photoshop x-icon x-ms-bmp",
  message: "imdn+xml rfc822",
  model: "gltf+json gltf-binary vnd.collada+xml vnd.moml+xml x3d+xml",
  text: `
    cache-manifest calender cmd css csv html javascript jsx less markdown mdx n3 plain richtext rtf
    tab-separated-values uri-list vcard vtt x-component x-gwt-rpc x-jquery-tmpl x-markdown x-org x-processing
    x-suse-ymp xml yaml
  `,
  "x-shader": "x-fragment x-vertex",
};

const COMPRESSIBLE = new Set(
  Object.entries(COMPRESSIBLE_BY_TYPE).flatMap(([top, subs]) =>
    subs.split(/\s+/).filter(Boolean).map((sub) => `${top}/${sub}`)
  ),
);

function compressible(contentType: string | null): boolean {
  if (!contentType) return false;
  return COMPRESSIBLE.has(contentType.split(";")[0]!.trim().toLowerCase());
}

/** The server's setting: the option, else the environment variable. */
export function automaticCompression(option: unknown): boolean {
  if (option !== undefined) return option === true;
  const env = process.env.DENO_SERVE_AUTOMATIC_COMPRESSION?.toLowerCase();
  return env === "1" || env === "true";
}

/** Tie-break order when two encodings have the same `q` (measured on Deno 2.9.8). */
const PRIORITY: Readonly<Record<string, number>> = { br: 3, gzip: 2, identity: 1 };

function preferredEncoding(acceptEncoding: string | null): "br" | "gzip" | undefined {
  if (!acceptEncoding) return undefined;
  let best: string | undefined;
  let bestQ = 0;
  for (const part of acceptEncoding.split(",")) {
    const [token, ...params] = part.split(";").map((s) => s.trim());
    if (!token || !Object.hasOwn(PRIORITY, token)) continue;
    const qParam = params.find((p) => /^q=/i.test(p));
    const q = qParam === undefined ? 1 : Number(qParam.slice(2));
    if (!(q > 0)) continue;
    if (best === undefined || q > bestQ || (q === bestQ && PRIORITY[token]! > PRIORITY[best]!)) {
      best = token;
      bestQ = q;
    }
  }
  return best === "br" || best === "gzip" ? best : undefined;
}

/** The response to send: `response` itself, or a compressed copy. */
export function maybeCompress(request: Request, response: Response): Response {
  if (request.method === "HEAD") return response;
  const h = response.headers;
  if (h.has("content-encoding") || h.has("content-range")) return response;
  if (/(^|,)\s*no-transform\s*(,|$)/i.test(h.get("cache-control") ?? "")) return response;
  if (!compressible(h.get("content-type"))) return response;
  const encoding = preferredEncoding(request.headers.get("accept-encoding"));
  if (!encoding) return response;
  if (h.get("content-length") === "0") return response;
  // Read `body` only now: once it has been read, Bun no longer sends the
  // content-type a string body implies (the response would go out as
  // `application/octet-stream`). Here the type is in the headers.
  const body = response.body;
  if (body === null) return response;

  const headers = new Headers(h);
  headers.delete("content-length");
  headers.set("content-encoding", encoding);
  const vary = headers.get("vary");
  if (!vary) headers.set("vary", "Accept-Encoding");
  else if (!/(^|,)\s*(accept-encoding|\*)\s*(,|$)/i.test(vary)) headers.set("vary", `${vary}, Accept-Encoding`);
  const etag = headers.get("etag");
  if (etag && !etag.startsWith("W/")) headers.set("etag", `W/${etag}`);
  const format = (encoding === "br" ? "brotli" : "gzip") as ConstructorParameters<typeof CompressionStream>[0];
  return new Response(body.pipeThrough(new CompressionStream(format)), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
