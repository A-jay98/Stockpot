package storelogo

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	xhtml "golang.org/x/net/html"
	"golang.org/x/net/html/atom"

	"github.com/a-jay98/stockpot/internal/llm"
)

// ErrNotFound means the store has no logo we could find (a local or generic
// name, or a chain with no usable image). Looking again won't help.
var ErrNotFound = errors.New("storelogo: no logo found")

// Fetcher gets pages, JSON and images from the public web (the importer's
// hardened fetcher: public addresses only, size and time limits).
type Fetcher interface {
	FetchPage(ctx context.Context, raw string) (body []byte, final *url.URL, err error)
	FetchJSON(ctx context.Context, raw string) ([]byte, error)
	FetchImage(ctx context.Context, raw string) ([]byte, error)
}

// Completer is the LLM router.
type Completer interface {
	Complete(ctx context.Context, req llm.Request) (llm.Response, error)
}

// Finder looks for a store's logo: an LLM names the chain (its Wikipedia
// article and website), then Wikidata's logo image or the site's app icon.
type Finder struct {
	Fetch Fetcher
	LLM   Completer
	// Wikipedia, Wikidata and Commons are the API bases (tests point them at
	// a fake); empty means the real sites.
	Wikipedia, Wikidata, Commons string
}

// Found is a logo image as fetched, and where it came from.
type Found struct {
	Image  []byte
	Source string
}

// Guess is what the LLM knows about a store name.
type Guess struct {
	Known     bool   `json:"known"`
	Name      string `json:"name"`
	Wikipedia string `json:"wikipedia"`
	Domain    string `json:"domain"`
}

const guessSystem = `You identify shops from the name someone typed into their household shopping app.
Answer only about a real store, chain or brand you are sure of. Use the region (the phone's time zone) to pick the local chain when a name is ambiguous ("Co-op" in Calgary is Calgary Co-op).
known=false when the name is generic ("bakery", "corner store", "farmers market"), a person's name, unclear, or a shop you don't know.
name: the store's official name. wikipedia: the exact title of its English Wikipedia article, or "" if it has none. domain: its main website's host for that region (e.g. "www.example.ca"), or "" if unsure.`

var guessSchema = json.RawMessage(`{"type":"object","additionalProperties":false,
 "required":["known","name","wikipedia","domain"],
 "properties":{"known":{"type":"boolean"},"name":{"type":"string"},"wikipedia":{"type":"string"},"domain":{"type":"string"}}}`)

// guess asks the LLM which store the name is.
func (f *Finder) guess(ctx context.Context, name, region string) (Guess, error) {
	in, _ := json.Marshal(map[string]string{"store": name, "region": region})
	resp, err := f.LLM.Complete(ctx, llm.Request{
		Ask:        fmt.Sprintf("Which store is %q?", name),
		Feature:    llm.Feature{Name: "store_logo", CacheTTL: cacheTTL},
		Priority:   llm.Background,
		Schema:     guessSchema,
		SchemaName: "store_logo",
		MaxTokens:  200,
		Messages:   []llm.Message{{Role: llm.RoleSystem, Text: guessSystem}, {Role: llm.RoleUser, Text: string(in)}},
	})
	if err != nil {
		return Guess{}, err
	}
	var g Guess
	if err := json.Unmarshal(resp.JSON, &g); err != nil {
		return Guess{}, fmt.Errorf("%w: %w", llm.ErrBadOutput, err)
	}
	return g, nil
}

// Find looks for name's logo. With no LLM to ask (quota, AI off) it tries
// the Wikipedia article of the same name, kept only if it is about a shop.
func (f *Finder) Find(ctx context.Context, name, region string) (Found, error) {
	g, err := f.guess(ctx, name, region)
	switch {
	case errors.Is(err, llm.ErrUnavailable):
		if errors.Is(err, llm.ErrDeferred) {
			return Found{}, err // quota is low: wait for it rather than guess
		}
		return f.fromWikipedia(ctx, name, true)
	case err != nil:
		return Found{}, err
	case !g.Known:
		return Found{}, ErrNotFound
	}
	var errs []error
	if g.Wikipedia != "" {
		found, err := f.fromWikipedia(ctx, g.Wikipedia, false)
		if err == nil {
			return found, nil
		}
		errs = append(errs, err)
	}
	if d := cleanDomain(g.Domain); d != "" {
		found, err := f.fromSite(ctx, d)
		if err == nil {
			return found, nil
		}
		errs = append(errs, err)
	}
	if len(errs) == 0 {
		return Found{}, ErrNotFound
	}
	return Found{}, errors.Join(errs...)
}

func (f *Finder) base(s, def string) string {
	if s != "" {
		return strings.TrimRight(s, "/")
	}
	return def
}

// retail words in a Wikipedia short description ("Canadian supermarket
// chain") that make a same-named article safe to take without the LLM.
var retail = regexp.MustCompile(`(?i)\b(store|stores|retail|retailer|supermarket|grocer|grocery|pharmacy|pharmacies|chain|hypermarket|warehouse club|department store|drugstore)\b`)

// fromWikipedia takes the logo (P154) of the Wikidata item behind a
// Wikipedia article. mustBeShop keeps only articles described as a shop.
func (f *Finder) fromWikipedia(ctx context.Context, title string, mustBeShop bool) (Found, error) {
	q := url.Values{"action": {"query"}, "titles": {title}, "prop": {"pageprops|description"}, "redirects": {"1"}, "format": {"json"}}
	body, err := f.Fetch.FetchJSON(ctx, f.base(f.Wikipedia, "https://en.wikipedia.org")+"/w/api.php?"+q.Encode())
	if err != nil {
		return Found{}, err
	}
	var page struct {
		Query struct {
			Pages map[string]struct {
				Title       string `json:"title"`
				Description string `json:"description"`
				PageProps   struct {
					Item string `json:"wikibase_item"`
				} `json:"pageprops"`
			} `json:"pages"`
		} `json:"query"`
	}
	if err := json.Unmarshal(body, &page); err != nil {
		return Found{}, fmt.Errorf("wikipedia: %w", err)
	}
	var item, desc, got string
	for _, p := range page.Query.Pages {
		item, desc, got = p.PageProps.Item, p.Description, p.Title
	}
	if !regexp.MustCompile(`^Q[0-9]+$`).MatchString(item) || (mustBeShop && !retail.MatchString(desc)) {
		return Found{}, ErrNotFound
	}
	body, err = f.Fetch.FetchJSON(ctx, f.base(f.Wikidata, "https://www.wikidata.org")+"/wiki/Special:EntityData/"+item+".json")
	if err != nil {
		return Found{}, err
	}
	file := logoFile(body, item)
	if file == "" {
		return Found{}, ErrNotFound
	}
	img, err := f.Fetch.FetchImage(ctx, f.base(f.Commons, "https://commons.wikimedia.org")+"/wiki/Special:FilePath/"+url.PathEscape(file)+"?width=512")
	if err != nil {
		return Found{}, err
	}
	return Found{Image: img, Source: "Wikipedia: " + got}, nil
}

// logoFile is the Commons file name of item's logo image (P154): the
// preferred one, else the first normal one.
func logoFile(entity []byte, item string) string {
	var e struct {
		Entities map[string]struct {
			Claims map[string][]struct {
				Rank     string `json:"rank"`
				Mainsnak struct {
					Value *struct {
						Value json.RawMessage `json:"value"`
					} `json:"datavalue"`
				} `json:"mainsnak"`
			} `json:"claims"`
		} `json:"entities"`
	}
	if json.Unmarshal(entity, &e) != nil {
		return ""
	}
	best := ""
	for _, c := range e.Entities[item].Claims["P154"] {
		var file string
		if c.Rank == "deprecated" || c.Mainsnak.Value == nil || json.Unmarshal(c.Mainsnak.Value.Value, &file) != nil {
			continue
		}
		if c.Rank == "preferred" {
			return file
		}
		if best == "" {
			best = file
		}
	}
	return best
}

var hostRe = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`)

// cleanDomain is a bare host from what the LLM wrote ("https://Foo.ca/" →
// "foo.ca"), or "" if it isn't one.
func cleanDomain(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if u, err := url.Parse(s); err == nil && u.Host != "" {
		s = u.Host
	}
	s = strings.TrimSuffix(strings.SplitN(s, "/", 2)[0], ".")
	if len(s) > 100 || !hostRe.MatchString(s) {
		return ""
	}
	return s
}

// fromSite takes the site's app icon: the largest apple-touch-icon or PNG
// icon its home page links, else /apple-touch-icon.png.
func (f *Finder) fromSite(ctx context.Context, host string) (Found, error) {
	home := "https://" + host + "/"
	var icons []string
	if body, final, err := f.Fetch.FetchPage(ctx, home); err == nil {
		icons = siteIcons(body, final)
	}
	icons = append(icons, "https://"+host+"/apple-touch-icon.png")
	var errs []error
	for _, u := range icons[:min(len(icons), 4)] {
		img, err := f.Fetch.FetchImage(ctx, u)
		if err == nil {
			return Found{Image: img, Source: host}, nil
		}
		errs = append(errs, err)
	}
	return Found{}, errors.Join(append(errs, ErrNotFound)...)
}

// siteIcons are the icon URLs a page links, best first: apple-touch-icons,
// then other icons by declared size; SVG and ICO files are left out (the
// photo pipeline can't read them).
func siteIcons(body []byte, base *url.URL) []string {
	root, err := xhtml.Parse(bytes.NewReader(body))
	if err != nil {
		return nil
	}
	type icon struct {
		href  string
		score int
	}
	var icons []icon
	var walk func(n *xhtml.Node)
	walk = func(n *xhtml.Node) {
		if n.Type == xhtml.ElementNode && n.DataAtom == atom.Link {
			var rel, href, sizes, typ string
			for _, a := range n.Attr {
				switch strings.ToLower(a.Key) {
				case "rel":
					rel = strings.ToLower(a.Val)
				case "href":
					href = a.Val
				case "sizes":
					sizes = strings.ToLower(a.Val)
				case "type":
					typ = strings.ToLower(a.Val)
				}
			}
			lower := strings.ToLower(href)
			if href != "" && strings.Contains(rel, "icon") && !strings.Contains(rel, "mask") &&
				!strings.HasSuffix(lower, ".svg") && !strings.HasSuffix(lower, ".ico") && typ != "image/svg+xml" && typ != "image/x-icon" {
				score := iconSize(sizes)
				if strings.Contains(rel, "apple-touch-icon") {
					score += 10_000
				}
				if u, err := base.Parse(href); err == nil && (u.Scheme == "https" || u.Scheme == "http") {
					icons = append(icons, icon{u.String(), score})
				}
			}
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(root)
	slices.SortStableFunc(icons, func(a, b icon) int { return b.score - a.score })
	out := make([]string, 0, len(icons))
	for _, i := range icons {
		if !slices.Contains(out, i.href) {
			out = append(out, i.href)
		}
	}
	return out
}

// iconSize is the largest side in a sizes attribute ("32x32 192x192").
func iconSize(sizes string) int {
	best := 0
	for _, s := range strings.Fields(sizes) {
		w, _, _ := strings.Cut(s, "x")
		if n, err := strconv.Atoi(w); err == nil && n > best {
			best = n
		}
	}
	return best
}
