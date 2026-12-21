<?php
/**
 * Plugin Name: Nove C Blog Bot
 * Description: Importa gli articoli generati dal bot del blog (repo GitHub danielcarta9c/Blog-Bot-WP) come articoli PROGRAMMATI. E' il sito che va a prenderli, ogni ora: nessuna chiamata in ingresso, quindi l'anti-bot dell'hosting non li blocca piu'.
 * Version: 1.1.0
 * Author: Nove C Ingegneria
 * Requires PHP: 7.4
 */

// Perche' esiste: SiteGround (sgcaptcha) blocca le chiamate in ingresso dai
// server di GitHub, quindi il bot non riesce piu' a creare il post via REST.
// Qui il verso si inverte: il bot lascia l'articolo in ops/queue.json nel repo
// pubblico, e WordPress lo scarica (chiamata in USCITA, non filtrata).
//
// Regole che il plugin garantisce:
// - il post nasce SEMPRE programmato (status future), mai pubblicato subito;
// - almeno 2 ore tra l'import e la pubblicazione (finestra di veto);
// - ogni articolo del bot viene importato UNA volta sola (anche se cestinato).

if (!defined('ABSPATH')) {
	exit;
}

define('NCBB_QUEUE_URL', 'https://raw.githubusercontent.com/danielcarta9c/Blog-Bot-WP/main/ops/queue.json');
define('NCBB_RAW_BASE', 'https://raw.githubusercontent.com/danielcarta9c/Blog-Bot-WP/main/');
define('NCBB_CATEGORY', 3);
define('NCBB_TEMPLATE', 'single-blog-nuovo.php');
define('NCBB_FALLBACK_MEDIA', 5026);
define('NCBB_MIN_LEAD', 2 * 3600);       // finestra di veto minima: 2 ore
define('NCBB_MAX_AGE', 14 * 86400);      // articoli in coda piu' vecchi di 14 giorni: ignorati
define('NCBB_PUBLISH_HOUR_UTC', 9);      // ora di uscita se va ricalcolata (09:00 UTC)
define('NCBB_CRON_HOOK', 'ncbb_controlla_coda');

// ---------------------------------------------------------------------------
// Pianificazione: controllo ogni ora (WP-Cron).
// ---------------------------------------------------------------------------
register_activation_hook(__FILE__, function () {
	if (!wp_next_scheduled(NCBB_CRON_HOOK)) {
		wp_schedule_event(time() + 60, 'hourly', NCBB_CRON_HOOK);
	}
});

register_deactivation_hook(__FILE__, function () {
	wp_clear_scheduled_hook(NCBB_CRON_HOOK);
});

// Auto-riparazione: se l'evento sparisce (aggiornamenti, migrazioni), lo rimette.
add_action('init', function () {
	if (!wp_next_scheduled(NCBB_CRON_HOOK)) {
		wp_schedule_event(time() + 60, 'hourly', NCBB_CRON_HOOK);
	}
});

add_action(NCBB_CRON_HOOK, 'ncbb_controlla_coda');

// ---------------------------------------------------------------------------
// Log leggibile in Strumenti -> Blog Bot (ultime 50 righe).
// ---------------------------------------------------------------------------
function ncbb_log($msg) {
	$log = get_option('ncbb_log', array());
	if (!is_array($log)) {
		$log = array();
	}
	array_unshift($log, wp_date('d/m/Y H:i') . ' - ' . $msg);
	update_option('ncbb_log', array_slice($log, 0, 50), false);
}

// Avviso email all'amministratore, al massimo una volta per chiave.
function ncbb_avvisa($chiave, $oggetto, $testo) {
	$avvisati = get_option('ncbb_avvisati', array());
	if (!is_array($avvisati)) {
		$avvisati = array();
	}
	if (isset($avvisati[$chiave])) {
		return;
	}
	$avvisati[$chiave] = time();
	update_option('ncbb_avvisati', array_slice($avvisati, -100, null, true), false);
	wp_mail(get_option('admin_email'), '[Blog Bot] ' . $oggetto, $testo . "\n\nDettagli: " . admin_url('tools.php?page=ncbb'));
}

// ---------------------------------------------------------------------------
// Data di uscita sicura: mai nel passato, mai prima di 2 ore da adesso, e
// almeno 1 giorno dopo l'articolo importato prima nello stesso giro.
// ---------------------------------------------------------------------------
function ncbb_data_uscita($data_gmt, $dopo = 0, $adesso = null) {
	$adesso = $adesso ?? time();
	$t = strtotime($data_gmt . ' UTC');
	if (!$t) {
		$t = 0;
	}
	$minimo = max($adesso + NCBB_MIN_LEAD, $dopo ? $dopo + 86400 : 0);
	if ($t < $minimo) {
		// prossime 09:00 UTC non prima del minimo
		$t = gmmktime(NCBB_PUBLISH_HOUR_UTC, 0, 0, (int) gmdate('n', $minimo), (int) gmdate('j', $minimo), (int) gmdate('Y', $minimo));
		if ($t < $minimo) {
			$t += 86400;
		}
	}
	return $t;
}

function ncbb_autore() {
	$admin = get_users(array('role' => 'administrator', 'number' => 1, 'orderby' => 'ID', 'order' => 'ASC', 'fields' => 'ID'));
	return $admin ? (int) $admin[0] : 1;
}

// ---------------------------------------------------------------------------
// Controllo della coda: scarica ops/queue.json e importa le novita'.
// ---------------------------------------------------------------------------
function ncbb_controlla_coda() {
	// Lock atomico: add_option fallisce se l'opzione esiste gia' (cron e
	// "Controlla adesso" insieme non importano due volte). Lock scaduto dopo 10 min.
	$lock = (int) get_option('ncbb_lock', 0);
	if ($lock && $lock < time() - 10 * MINUTE_IN_SECONDS) {
		delete_option('ncbb_lock');
	}
	if (!add_option('ncbb_lock', time(), '', 'no')) {
		return 'Controllo gia\' in corso.';
	}
	try {
		return ncbb_controlla_coda_interno();
	} finally {
		delete_option('ncbb_lock');
	}
}

// Registro degli import salvato SUBITO (anche a meta' giro): se il giro si
// interrompe, un articolo gia' importato non viene mai reimportato.
function ncbb_segna($id, $valore) {
	$importati = get_option('ncbb_importati', array());
	if (!is_array($importati)) {
		$importati = array();
	}
	$importati[$id] = $valore;
	update_option('ncbb_importati', array_slice($importati, -200, null, true), false);
}

function ncbb_controlla_coda_interno() {
	update_option('ncbb_ultimo_controllo', time(), false);
	$res = wp_remote_get(NCBB_QUEUE_URL . '?t=' . time(), array('timeout' => 20));
	if (is_wp_error($res) || wp_remote_retrieve_response_code($res) !== 200) {
		$err = is_wp_error($res) ? $res->get_error_message() : 'HTTP ' . wp_remote_retrieve_response_code($res);
		ncbb_log('ERRORE lettura coda da GitHub: ' . $err);
		ncbb_avvisa('coda-' . gmdate('Y-m-d'), 'non riesco a leggere la coda', "Il sito non riesce a scaricare la coda degli articoli da GitHub ($err).");
		return 'Errore lettura coda: ' . $err;
	}
	$coda = json_decode(wp_remote_retrieve_body($res), true);
	if (!is_array($coda) || !isset($coda['articoli']) || !is_array($coda['articoli'])) {
		ncbb_log('ERRORE: coda non valida (JSON inatteso).');
		return 'Coda non valida.';
	}

	$importati = get_option('ncbb_importati', array());
	if (!is_array($importati)) {
		$importati = array();
	}
	$nuovi = 0;
	$ultima_uscita = 0;
	// dal piu' vecchio al piu' recente: le date di uscita restano in ordine
	$articoli = $coda['articoli'];
	usort($articoli, function ($a, $b) {
		return strcmp((string) ($a['creato_gmt'] ?? ''), (string) ($b['creato_gmt'] ?? ''));
	});
	foreach ($articoli as $a) {
		$id = isset($a['id']) ? sanitize_key($a['id']) : '';
		if ($id === '') {
			continue;
		}
		if (isset($importati[$id])) {
			// 'in-corso' = un giro precedente si e' interrotto durante l'import:
			// NON si riprova da soli (potrebbe esserci un post a meta'), si avvisa.
			if ($importati[$id] === 'in-corso') {
				ncbb_segna($id, 'interrotto');
				ncbb_log("ATTENZIONE $id: import interrotto in un giro precedente. Controlla gli articoli programmati; non verra' ritentato.");
				ncbb_avvisa('interrotto-' . $id, 'import interrotto', "L'import di \"" . ($a['titolo'] ?? $id) . "\" si e' interrotto. Controlla tra gli articoli programmati/bozze: potrebbe esserci un post incompleto. Non verra' ritentato in automatico.");
			}
			continue;
		}
		$creato = empty($a['creato_gmt']) ? 0 : strtotime($a['creato_gmt'] . ' UTC');
		if (!$creato || $creato < time() - NCBB_MAX_AGE) {
			ncbb_segna($id, 'scaduto');
			ncbb_log("Saltato $id: in coda da piu' di 14 giorni (o senza data).");
			continue;
		}
		$esistente = get_page_by_path(sanitize_title($a['slug'] ?? ''), OBJECT, array('post'));
		if ($esistente) {
			ncbb_segna($id, (int) $esistente->ID);
			ncbb_log("Saltato $id: esiste gia' un articolo con lo stesso indirizzo (post {$esistente->ID}).");
			ncbb_avvisa('esiste-' . $id, 'articolo non importato (indirizzo gia\' usato)', "\"" . ($a['titolo'] ?? $id) . "\" non e' stato importato: esiste gia' un articolo con lo stesso indirizzo (post {$esistente->ID}).");
			continue;
		}
		ncbb_segna($id, 'in-corso');
		$esito = ncbb_importa($a, $ultima_uscita);
		if (is_wp_error($esito)) {
			// nessun post creato: si puo' ritentare al prossimo giro
			$importati_ora = get_option('ncbb_importati', array());
			unset($importati_ora[$id]);
			update_option('ncbb_importati', $importati_ora, false);
			ncbb_log("ERRORE import $id: " . $esito->get_error_message());
			ncbb_avvisa('import-' . $id, 'articolo non importato', "L'articolo \"" . ($a['titolo'] ?? $id) . '" non e\' stato importato: ' . $esito->get_error_message() . ' (ritento ogni ora)');
			continue;
		}
		ncbb_segna($id, $esito['post_id']);
		$ultima_uscita = $esito['uscita'];
		$nuovi++;
		if ($esito['bozza']) {
			ncbb_log(sprintf('ATTENZIONE: "%s" -> post %d lasciato in BOZZA: il testo non risulta salvato nei campi del template.', $a['titolo'] ?? $id, $esito['post_id']));
			ncbb_avvisa('bozza-' . $id, 'articolo lasciato in bozza', "\"" . ($a['titolo'] ?? $id) . "\" e' stato creato ma il testo non risulta salvato: l'ho lasciato in BOZZA (post {$esito['post_id']}), non uscira' da solo.");
			continue;
		}
		ncbb_log(sprintf(
			'Importato "%s" -> post %d, programmato per %s%s',
			$a['titolo'] ?? $id,
			$esito['post_id'],
			wp_date('d/m/Y H:i', $esito['uscita']),
			$esito['immagine'] ? '' : ' (immagine di riserva)'
		));
	}
	return $nuovi ? "Importati $nuovi articoli." : 'Nessun articolo nuovo in coda.';
}

// ---------------------------------------------------------------------------
// Import di un articolo: post programmato + campi ACF + Rank Math + immagine.
// ---------------------------------------------------------------------------
function ncbb_importa($a, $dopo) {
	foreach (array('titolo', 'slug', 'contenuto_html', 'data_gmt') as $campo) {
		if (empty($a[$campo]) || !is_string($a[$campo])) {
			return new WP_Error('ncbb_campo', "campo mancante: $campo");
		}
	}
	if (!function_exists('update_field')) {
		return new WP_Error('ncbb_acf', 'ACF non attivo: il template del blog legge il testo dai campi ACF');
	}

	$uscita = ncbb_data_uscita($a['data_gmt'], $dopo);
	$data_gmt = gmdate('Y-m-d H:i:s', $uscita);
	$seo = isset($a['seo']) && is_array($a['seo']) ? $a['seo'] : array();

	$post_id = wp_insert_post(wp_slash(array(
		'post_type'     => 'post',
		'post_status'   => 'future',
		'post_title'    => wp_strip_all_tags($a['titolo']),
		'post_name'     => sanitize_title($a['slug']),
		'post_excerpt'  => sanitize_text_field($a['riassunto'] ?? ''),
		'post_content'  => '',
		'post_author'   => ncbb_autore(),
		'post_date_gmt' => $data_gmt,
		'post_date'     => get_date_from_gmt($data_gmt),
		'post_category' => array(NCBB_CATEGORY),
		'meta_input'    => array(
			'_wp_page_template'       => NCBB_TEMPLATE,
			'rank_math_focus_keyword' => sanitize_text_field($seo['focus_keyword'] ?? ''),
			'rank_math_title'         => sanitize_text_field($seo['titolo'] ?? ''),
			'rank_math_description'   => sanitize_text_field($seo['descrizione'] ?? ''),
			'_ncbb_id'                => sanitize_key($a['id'] ?? ''),
			'_ncbb_faq'               => wp_json_encode(ncbb_faq_pulite($a['faq'] ?? array())),
		),
	)), true);
	if (is_wp_error($post_id)) {
		return $post_id;
	}
	// Garanzia: se per qualunque motivo WordPress l'ha pubblicato subito, torna programmato.
	if (get_post_status($post_id) !== 'future') {
		wp_update_post(array('ID' => $post_id, 'post_status' => 'future', 'post_date_gmt' => $data_gmt, 'post_date' => get_date_from_gmt($data_gmt)));
	}

	// Testo nei campi ACF (come faceva il bot via REST: acf.titoli + acf.estratto).
	update_field(ncbb_acf_chiave('titoli', $post_id), array(
		'titolo_h2'            => '',
		'testo'                => wp_kses_post($a['contenuto_html']),
		'testo_call_to_action' => wp_kses_post($a['cta_html'] ?? ''),
	), $post_id);
	update_field(ncbb_acf_chiave('estratto', $post_id), sanitize_text_field($a['estratto'] ?? ''), $post_id);

	// Controllo: se il testo non risulta salvato, il post NON deve uscire vuoto.
	$bozza = false;
	$salvato = function_exists('get_field') ? get_field('titoli', $post_id) : null;
	if (!is_array($salvato) || trim((string) ($salvato['testo'] ?? '')) === '') {
		wp_update_post(array('ID' => $post_id, 'post_status' => 'draft'));
		$bozza = true;
	}

	// Prima l'immagine di riserva, poi quella vera: se il download si pianta,
	// il post ha comunque un'immagine.
	set_post_thumbnail($post_id, NCBB_FALLBACK_MEDIA);
	$immagine = ncbb_immagine($a, $post_id);
	if ($immagine) {
		set_post_thumbnail($post_id, $immagine);
	}

	return array('post_id' => (int) $post_id, 'uscita' => $uscita, 'immagine' => (bool) $immagine, 'bozza' => $bozza);
}

// Domande frequenti del bot: solo testo, max 6.
function ncbb_faq_pulite($faq) {
	$out = array();
	foreach ((array) $faq as $f) {
		if (!is_array($f)) {
			continue;
		}
		$d = sanitize_text_field($f['domanda'] ?? '');
		$r = sanitize_text_field($f['risposta'] ?? '');
		if ($d !== '' && $r !== '') {
			$out[] = array('domanda' => $d, 'risposta' => $r);
		}
	}
	return array_slice($out, 0, 6);
}

// ---------------------------------------------------------------------------
// Ricerca su Google e sugli assistenti AI (dic 2026).
// ---------------------------------------------------------------------------

// 1) Tag <title> sugli articoli del blog. Il template single-blog-nuovo.php
// non lo stampa (verificato sulla pagina live: nessun <title> nell'head), quindi
// il titolo SEO di Rank Math non arrivava a Google. Lo stampiamo noi SOLO se il
// tema non dichiara il supporto title-tag (in quel caso lo fa gia' WordPress) e
// solo sugli articoli con quel template: nessun doppione sulle altre pagine.
add_action('wp_head', function () {
	if (!is_singular('post') || current_theme_supports('title-tag')) {
		return;
	}
	if (get_page_template_slug(get_queried_object_id()) !== NCBB_TEMPLATE) {
		return;
	}
	echo '<title>' . esc_html(wp_get_document_title()) . '</title>' . "\n";
}, 1);

// 2) Domande frequenti marcate per i motori (FAQPage), dagli articoli del bot.
add_action('wp_head', function () {
	if (!is_singular('post')) {
		return;
	}
	$faq = json_decode((string) get_post_meta(get_queried_object_id(), '_ncbb_faq', true), true);
	if (empty($faq) || !is_array($faq)) {
		return;
	}
	$voci = array();
	foreach ($faq as $f) {
		if (!empty($f['domanda']) && !empty($f['risposta'])) {
			$voci[] = array(
				'@type'          => 'Question',
				'name'           => $f['domanda'],
				'acceptedAnswer' => array('@type' => 'Answer', 'text' => $f['risposta']),
			);
		}
	}
	if ($voci) {
		$dati = array('@context' => 'https://schema.org', '@type' => 'FAQPage', 'mainEntity' => $voci);
		echo '<script type="application/ld+json">' . wp_json_encode($dati, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . '</script>' . "\n";
	}
}, 20);

// 3) /llms.txt: indice del sito per gli assistenti AI (ChatGPT, Perplexity...),
// generato al volo: pagine principali + articoli del blog con il riassunto.
// Se un giorno si mette un file llms.txt vero sul server, vince quello.
add_action('init', function () {
	$percorso = wp_parse_url($_SERVER['REQUEST_URI'] ?? '', PHP_URL_PATH);
	if ($percorso !== '/llms.txt') {
		return;
	}
	$righe = array();
	$righe[] = '# ' . get_bloginfo('name');
	$righe[] = '';
	$righe[] = '> Nove C Ingegneria: ESCo certificata UNI CEI 11352 con sedi a Roma e Milano. Efficienza energetica e incentivi per case, ville e condomini: pompe di calore, Conto Termico 3.0 con sconto in fattura, fotovoltaico, comunita\' energetiche.';
	$righe[] = '';
	$righe[] = '## Pagine principali';
	$righe[] = '- [Home](' . home_url('/') . ')';
	foreach (array('conto-termico' => 'Conto Termico 3.0 con sconto in fattura', 'casi-studio' => 'Casi studio', 'chi-siamo' => 'Chi siamo', 'approfondimenti' => 'Tutti gli articoli', 'contatti' => 'Contatti') as $slug => $nome) {
		$pagina = get_page_by_path($slug);
		if ($pagina && $pagina->post_status === 'publish') {
			$righe[] = '- [' . $nome . '](' . get_permalink($pagina) . ')';
		}
	}
	$righe[] = '';
	$righe[] = '## Articoli';
	$articoli = get_posts(array('post_type' => 'post', 'post_status' => 'publish', 'category' => NCBB_CATEGORY, 'numberposts' => 100, 'orderby' => 'date', 'order' => 'DESC'));
	foreach ($articoli as $art) {
		$riassunto = trim(wp_strip_all_tags(get_the_excerpt($art)));
		$righe[] = '- [' . wp_strip_all_tags(get_the_title($art)) . '](' . get_permalink($art) . ')' . ($riassunto !== '' ? ': ' . $riassunto : '');
	}
	header('Content-Type: text/plain; charset=utf-8');
	echo implode("\n", $righe) . "\n";
	exit;
}, 0);

// Chiave ACF del campo (per nome) tra i gruppi di campi che valgono per questo
// post: piu' sicuro del solo nome su un post appena creato.
function ncbb_acf_chiave($nome, $post_id) {
	if (function_exists('acf_get_field_groups') && function_exists('acf_get_fields')) {
		foreach (acf_get_field_groups(array('post_id' => $post_id)) as $gruppo) {
			foreach ((array) acf_get_fields($gruppo) as $campo) {
				if (isset($campo['name'], $campo['key']) && $campo['name'] === $nome) {
					return $campo['key'];
				}
			}
		}
	}
	return $nome;
}

// Scarica l'immagine dal repo e la carica nella libreria media (alt = focus keyword).
function ncbb_immagine($a, $post_id) {
	$path = isset($a['immagine']['path']) ? (string) $a['immagine']['path'] : '';
	if (!preg_match('#^ops/queue/img/[a-z0-9-]+\.(jpe?g|png|webp)$#', $path)) {
		return 0;
	}
	require_once ABSPATH . 'wp-admin/includes/file.php';
	require_once ABSPATH . 'wp-admin/includes/media.php';
	require_once ABSPATH . 'wp-admin/includes/image.php';

	$tmp = download_url(NCBB_RAW_BASE . $path, 60);
	if (is_wp_error($tmp)) {
		ncbb_log('Immagine non scaricata: ' . $tmp->get_error_message());
		return 0;
	}
	$alt = sanitize_text_field($a['immagine']['alt'] ?? '');
	$media_id = media_handle_sideload(array('name' => basename($path), 'tmp_name' => $tmp), $post_id, $alt);
	if (is_wp_error($media_id)) {
		@unlink($tmp);
		ncbb_log('Immagine non caricata: ' . $media_id->get_error_message());
		return 0;
	}
	update_post_meta($media_id, '_wp_attachment_image_alt', $alt);
	return (int) $media_id;
}

// ---------------------------------------------------------------------------
// Pagina Strumenti -> Blog Bot: stato, articoli importati, "Controlla adesso".
// ---------------------------------------------------------------------------
add_action('admin_menu', function () {
	add_management_page('Blog Bot Nove C', 'Blog Bot', 'manage_options', 'ncbb', 'ncbb_pagina');
});

add_action('admin_post_ncbb_controlla', function () {
	if (!current_user_can('manage_options')) {
		wp_die('Permesso negato');
	}
	check_admin_referer('ncbb_controlla');
	$msg = ncbb_controlla_coda();
	wp_safe_redirect(add_query_arg('ncbb_msg', rawurlencode($msg), admin_url('tools.php?page=ncbb')));
	exit;
});

function ncbb_pagina() {
	if (!current_user_can('manage_options')) {
		return;
	}
	$ultimo = (int) get_option('ncbb_ultimo_controllo', 0);
	$prossimo = wp_next_scheduled(NCBB_CRON_HOOK);
	$importati = array_reverse(get_option('ncbb_importati', array()), true);
	$log = get_option('ncbb_log', array());
	echo '<div class="wrap"><h1>Blog Bot Nove C</h1>';
	if (isset($_GET['ncbb_msg'])) {
		echo '<div class="notice notice-info"><p>' . esc_html(wp_unslash($_GET['ncbb_msg'])) . '</p></div>';
	}
	echo '<p>Il sito controlla ogni ora la coda del bot su GitHub e crea gli articoli nuovi come <strong>programmati</strong> (mai pubblicati subito).</p>';
	echo '<p>Ultimo controllo: <strong>' . ($ultimo ? esc_html(wp_date('d/m/Y H:i', $ultimo)) : 'mai') . '</strong>';
	echo ' &middot; Prossimo: <strong>' . ($prossimo ? esc_html(wp_date('d/m/Y H:i', $prossimo)) : 'non pianificato') . '</strong></p>';
	echo '<form method="post" action="' . esc_url(admin_url('admin-post.php')) . '">';
	wp_nonce_field('ncbb_controlla');
	echo '<input type="hidden" name="action" value="ncbb_controlla">';
	submit_button('Controlla adesso', 'primary', 'submit', false);
	echo '</form>';

	echo '<h2>Articoli importati</h2>';
	if (!$importati) {
		echo '<p>Nessuno, per ora.</p>';
	} else {
		echo '<table class="widefat striped"><thead><tr><th>Articolo del bot</th><th>Post</th></tr></thead><tbody>';
		foreach (array_slice($importati, 0, 20, true) as $id => $post_id) {
			$cella = is_int($post_id) && get_post($post_id)
				? '<a href="' . esc_url(get_edit_post_link($post_id)) . '">' . esc_html(get_the_title($post_id)) . '</a> (' . esc_html(get_post_status($post_id)) . ')'
				: esc_html((string) $post_id);
			echo '<tr><td>' . esc_html($id) . '</td><td>' . $cella . '</td></tr>';
		}
		echo '</tbody></table>';
	}

	echo '<h2>Registro</h2><pre style="background:#fff;padding:10px;max-height:400px;overflow:auto">';
	echo $log ? esc_html(implode("\n", $log)) : 'Vuoto.';
	echo '</pre></div>';
}
