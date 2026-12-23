package discover

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/a-jay98/stockpot/internal/recipes"
	"github.com/a-jay98/stockpot/internal/recipes/lines"
)

// SourceTheMealDB is TheMealDB (themealdb.com). Its terms allow copying what
// the API returns, with credit; a released app needs a supporter key.
const SourceTheMealDB = "themealdb"

// MealDBImageHosts are the hosts TheMealDB photos come from.
var MealDBImageHosts = []string{"www.themealdb.com", "themealdb.com"}

// TheMealDB client limits. The whole database is about 800 meals, one
// request per first letter.
const (
	mealDBOrigin  = "https://www.themealdb.com"
	mealDBTestKey = "1" // the shared test key only works on v1
	mealDBTimeout = 20 * time.Second
	mealDBMaxBody = 8 << 20
	mealDBPause   = 300 * time.Millisecond
	mealDBLetters = "abcdefghijklmnopqrstuvwxyz"
)

// Errors a source reports.
var (
	// ErrBadKey: the source refused the key; trying again won't help.
	ErrBadKey = errors.New("the source refused the API key")
	// ErrSource: network trouble or an answer we can't read.
	ErrSource = errors.New("the source could not be read")
)

// MealDB reads every recipe from TheMealDB.
type MealDB struct {
	client    *http.Client
	key       func() string
	userAgent string
	origin    string        // tests point it at a fake
	pause     time.Duration // between requests
}

// NewMealDB returns the source. key is a live setting.
func NewMealDB(client *http.Client, key func() string, userAgent string) *MealDB {
	c := *client
	c.Timeout = mealDBTimeout
	// The key is in the path, so never follow it to another host.
	c.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) > 3 || req.URL.Host != via[0].URL.Host {
			return errors.New("unexpected redirect")
		}
		return nil
	}
	return &MealDB{client: &c, key: key, userAgent: userAgent, origin: mealDBOrigin, pause: mealDBPause}
}

// Name implements Source.
func (*MealDB) Name() string { return SourceTheMealDB }

// Ready implements Source: it needs a key.
func (m *MealDB) Ready() bool { return m.key() != "" }

// All implements Source.
func (m *MealDB) All(ctx context.Context) ([]Recipe, error) {
	key := m.key()
	versions := []string{"v2", "v1"} // supporter keys belong on v2
	if key == mealDBTestKey {
		versions = []string{"v1"}
	}
	var out []Recipe
	seen := map[string]bool{}
	for i, letter := range mealDBLetters {
		if i > 0 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(m.pause):
			}
		}
		meals, err := m.letter(ctx, versions[0], key, letter)
		if i == 0 && errors.Is(err, ErrBadKey) && len(versions) > 1 {
			versions = versions[1:]
			meals, err = m.letter(ctx, versions[0], key, letter)
		}
		if err != nil {
			return nil, err
		}
		for _, meal := range meals {
			if r, ok := meal.recipe(); ok && !seen[r.SourceID] {
				seen[r.SourceID] = true
				out = append(out, r)
			}
		}
	}
	return out, nil
}

// letter gets the meals whose name starts with letter. Errors never carry
// the request URL: it holds the key.
func (m *MealDB) letter(ctx context.Context, version, key string, letter rune) ([]meal, error) {
	u := fmt.Sprintf("%s/api/json/%s/%s/search.php?f=%c", m.origin, version, url.PathEscape(key), letter)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, fmt.Errorf("%w: bad request", ErrSource)
	}
	req.Header.Set("User-Agent", m.userAgent)
	req.Header.Set("Accept", "application/json")
	resp, err := m.client.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return nil, fmt.Errorf("%w: %w", ErrSource, err)
	}
	defer func() { _ = resp.Body.Close() }()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound: // an unknown key is a 404
		return nil, ErrBadKey
	default:
		return nil, fmt.Errorf("%w: HTTP %d", ErrSource, resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, mealDBMaxBody+1))
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrSource, err)
	}
	if len(body) > mealDBMaxBody {
		return nil, fmt.Errorf("%w: answer too large", ErrSource)
	}
	var ans struct {
		Meals json.RawMessage `json:"meals"`
	}
	if err := json.Unmarshal(body, &ans); err != nil {
		return nil, fmt.Errorf("%w: not JSON", ErrSource)
	}
	// No match is null (or, on some endpoints, a string).
	if len(ans.Meals) == 0 || ans.Meals[0] != '[' {
		return nil, nil
	}
	var meals []meal
	if err := json.Unmarshal(ans.Meals, &meals); err != nil {
		return nil, fmt.Errorf("%w: unexpected JSON", ErrSource)
	}
	return meals, nil
}

// meal is a meal as the API sends it: strIngredient1…20, strMeasure1…20.
type meal map[string]any

func (m meal) str(key string) string {
	s, _ := m[key].(string)
	return strings.TrimSpace(s)
}

var mealID = regexp.MustCompile(`^[0-9]{1,12}$`)

// recipe converts a meal; ok is false when it isn't a usable recipe.
func (m meal) recipe() (Recipe, bool) {
	id := m.str("idMeal")
	r := Recipe{
		SourceID: id, Title: strings.Join(strings.Fields(m.str("strMeal")), " "),
		Category: m.str("strCategory"), Area: m.str("strArea"),
		Steps:     splitSteps(m.str("strInstructions")),
		PageURL:   mealDBOrigin + "/meal/" + id,
		OriginURL: webURL(m.str("strSource")),
		ImageURL:  webURL(m.str("strMealThumb")),
	}
	if r.Category == "Miscellaneous" { // says nothing
		r.Category = ""
	}
	for _, t := range append([]string{r.Category, r.Area}, strings.Split(m.str("strTags"), ",")...) {
		if t = strings.ToLower(strings.TrimSpace(t)); t != "" && len([]rune(t)) <= 40 && len(r.Tags) < 10 {
			r.Tags = append(r.Tags, t)
		}
	}
	for i := 1; i <= 20; i++ {
		name := strings.Join(strings.Fields(m.str(fmt.Sprintf("strIngredient%d", i))), " ")
		if name == "" {
			continue
		}
		if lines.IsUnit(name) { // "2 Cloves" would read as an amount of nothing
			name = "Whole " + strings.ToLower(name)
		}
		r.Lines = append(r.Lines, Line{Raw: joinMeasure(m.str(fmt.Sprintf("strMeasure%d", i)), name), Name: name})
	}
	if !mealID.MatchString(id) || len(r.Lines) < 2 || len(r.Steps) == 0 {
		return r, false
	}
	return r, recipes.CheckContent(recipes.Content{Title: r.Title, Ingredients: r.raws(), Steps: r.Steps}) == nil
}

// webURL is s when it is an http(s) URL, else "".
func webURL(s string) string {
	u, err := url.Parse(s)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil || len(s) > 2000 {
		return ""
	}
	return s
}

var (
	stepMark = regexp.MustCompile(`(?i)^(?:step\s*\d+\s*[:.)-]*|\d+\s*[.)](?:\s+|$)|\d+$|[▢•*-]\s*)\s*`)

	measureNum  = regexp.MustCompile(`^(?:\d+\s*[½¼¾⅓⅔⅛⅜⅝⅞]|[½¼¾⅓⅔⅛⅜⅝⅞]|\d+\s+\d+/\d+|\d+/\d+|\d+(?:[.,]\d+)?)(?:\s*(?:-|–|to)\s*(?:\d+/\d+|\d+(?:\.\d+)?))?`)
	measureWord = regexp.MustCompile(`^[a-zA-Z]+\.?`)
	partOf      = regexp.MustCompile(`(?i)^(juice|zest|zest and juice|juice and zest) of `)
	multiplied  = regexp.MustCompile(`^[x×]\s*\d`)
)

// splitSteps turns the instructions into steps, one per line, without
// "step 1" headings and list numbers.
func splitSteps(s string) []recipes.Step {
	var out []recipes.Step
	for _, l := range strings.FieldsFunc(s, func(r rune) bool { return r == '\n' || r == '\r' }) {
		l = strings.TrimSpace(stepMark.ReplaceAllString(strings.TrimSpace(l), ""))
		if l != "" {
			out = append(out, recipes.Step{Text: l})
		}
	}
	return out
}

// mealUnits are TheMealDB's spellings that lines.Parse doesn't know.
var mealUnits = map[string]string{
	"tblsp": "tbsp", "tbls": "tbsp", "tbsps": "tbsp", "tsps": "tsp", "handfull": "handful",
}

// measureNotes are measures that say what an ingredient is for, in the words
// lines.Parse treats as optional.
var measureNotes = map[string]string{
	"to taste": "to taste", "to serve": "for serving", "garnish": "for garnish", "for garnish": "for garnish",
}

// joinMeasure writes a measure and an ingredient as one recipe line that
// lines.Parse reads: amount and unit first, preparation after a comma
// ("1 small finely diced", "Red Onions" → "1 Red Onions, small finely diced").
func joinMeasure(measure, name string) string {
	m := strings.Join(strings.Fields(measure), " ")
	if m == "" {
		return name
	}
	if n, ok := measureNotes[strings.ToLower(m)]; ok {
		return name + ", " + n
	}
	if partOf.MatchString(m) {
		return m + " " + name
	}
	note := func(lead, rest string) string {
		rest = strings.Trim(rest, " ,;/()-")
		if rest == "" {
			return lead + name
		}
		return lead + name + ", " + rest
	}
	num := strings.TrimSpace(measureNum.FindString(m))
	if num == "" {
		if lines.IsUnit(m) { // "pinch", "Bunch"
			return "1 " + strings.ToLower(m) + " " + name
		}
		return note("", m)
	}
	rest := strings.TrimSpace(strings.TrimPrefix(m, num))
	if multiplied.MatchString(rest) { // "2 x 400g tins"
		return m + " " + name
	}
	word := measureWord.FindString(rest)
	switch unit := strings.ToLower(word); {
	case unit == "cm" || unit == "inch" || unit == "mm": // a size, not an amount
		return note("", m)
	case mealUnits[unit] != "":
		return note(num+" "+mealUnits[unit]+" ", rest[len(word):])
	case word != "" && lines.IsUnit(word):
		return note(num+" "+word+" ", rest[len(word):])
	}
	return note(num+" ", rest)
}
