package publicapi

import (
	"bytes"
	"context"
	"time"

	openapi_types "github.com/oapi-codegen/runtime/types"

	"github.com/a-jay98/stockpot/api"
)

// Server implements StrictServerInterface on a Service.
type Server struct{ svc *Service }

var _ StrictServerInterface = (*Server)(nil)

// GetContract serves getContract.
func (*Server) GetContract(context.Context, GetContractRequestObject) (GetContractResponseObject, error) {
	return GetContract200ApplicationyamlResponse{Body: bytes.NewReader(api.PublicYAML), ContentLength: int64(len(api.PublicYAML))}, nil
}

// GetMe serves getMe.
func (s *Server) GetMe(ctx context.Context, _ GetMeRequestObject) (GetMeResponseObject, error) {
	c, err := s.svc.Me(ctx)
	if err != nil {
		return nil, err
	}
	return GetMe200JSONResponse{
		Person: c.Person, Household: c.Household, App: c.App, Scopes: toScopes(c.Scopes), KeyExpiresAt: c.KeyExpiresAt,
	}, nil
}

// GetList serves getList.
func (s *Server) GetList(ctx context.Context, r GetListRequestObject) (GetListResponseObject, error) {
	items, err := s.svc.List(ctx, deref(r.Params.Ticked))
	if err != nil {
		return nil, err
	}
	out := GetList200JSONResponse{Items: make([]ListItem, len(items))}
	for i, v := range items {
		out.Items[i] = ListItem{
			Id: v.ID, Name: v.Name, Amount: v.Amount, Unit: v.Unit, Category: v.Category, Stores: v.Stores, Note: v.Note,
			AddedBy: v.AddedBy, AddedVia: v.AddedVia, AddedAt: v.AddedAt, Ticked: v.Ticked,
		}
	}
	return out, nil
}

// AddListItems serves addListItems.
func (s *Server) AddListItems(ctx context.Context, r AddListItemsRequestObject) (AddListItemsResponseObject, error) {
	in := ListAddition{Text: r.Body.Text}
	for _, v := range deref(r.Body.Items) {
		in.Items = append(in.Items, NewItem{Name: v.Name, Amount: deref(v.Amount), Unit: deref(v.Unit), Store: deref(v.Store), Note: deref(v.Note)})
	}
	got, err := s.svc.AddToList(ctx, deref(r.Params.IdempotencyKey), in)
	if err != nil {
		return nil, err
	}
	return AddListItems200JSONResponse{Added: names(got.Items), AlreadyOnList: got.Already, Items: toAdded(got.Items), Say: got.Say()}, nil
}

// UpdateListItem serves updateListItem.
func (s *Server) UpdateListItem(ctx context.Context, r UpdateListItemRequestObject) (UpdateListItemResponseObject, error) {
	b := r.Body
	err := s.svc.UpdateListItem(ctx, deref(r.Params.IdempotencyKey), r.Id, ListEdit{
		Name: b.Name, Amount: b.Amount, Unit: b.Unit, Stores: b.Stores, Note: b.Note, Ticked: b.Ticked,
	})
	return UpdateListItem204Response{}, err
}

// RemoveListItem serves removeListItem.
func (s *Server) RemoveListItem(ctx context.Context, r RemoveListItemRequestObject) (RemoveListItemResponseObject, error) {
	return RemoveListItem204Response{}, s.svc.RemoveListItem(ctx, deref(r.Params.IdempotencyKey), r.Id)
}

// GetKitchen serves getKitchen.
func (s *Server) GetKitchen(ctx context.Context, r GetKitchenRequestObject) (GetKitchenResponseObject, error) {
	p := r.Params
	q := KitchenQuery{
		Search: deref(p.Q), Place: string(deref(p.Place)), ExpiresWithin: p.ExpiresWithin, Low: p.Low,
		Limit: defaultLimit, Cursor: deref(p.Cursor),
	}
	if p.Limit != nil {
		q.Limit = *p.Limit
	}
	page, err := s.svc.Kitchen(ctx, q)
	if err != nil {
		return nil, err
	}
	out := GetKitchen200JSONResponse{Items: make([]KitchenItem, len(page.Items))}
	if page.Next != "" {
		out.NextCursor = &page.Next
	}
	for i, v := range page.Items {
		out.Items[i] = KitchenItem{
			Id: v.ID, Name: v.Name, AmountKind: KitchenItemAmountKind(v.AmountKind), Amount: v.Amount, Unit: v.Unit,
			Portions: v.Portions, Level: (*Level)(v.Level), Low: v.Low, Place: (*Place)(v.Place), Location: v.Location,
			ExpiresOn: toDate(v.ExpiresOn), ExpiryKind: (*KitchenItemExpiryKind)(v.ExpiryKind), OpenedOn: toDate(v.OpenedOn),
		}
	}
	return out, nil
}

// defaultLimit is the page size in the contract.
const defaultLimit = 100

// AddKitchenItems serves addKitchenItems.
func (s *Server) AddKitchenItems(ctx context.Context, r AddKitchenItemsRequestObject) (AddKitchenItemsResponseObject, error) {
	in := KitchenAddition{Text: r.Body.Text}
	for _, v := range deref(r.Body.Items) {
		n := NewStock{Name: v.Name, Amount: deref(v.Amount), Unit: deref(v.Unit), Place: string(deref(v.Place))}
		if v.ExpiresOn != nil {
			n.ExpiresOn = v.ExpiresOn.String()
		}
		in.Items = append(in.Items, n)
	}
	got, err := s.svc.AddToKitchen(ctx, deref(r.Params.IdempotencyKey), in)
	if err != nil {
		return nil, err
	}
	return AddKitchenItems200JSONResponse{Added: names(got.Items), Items: toAdded(got.Items), Say: got.Say()}, nil
}

// UpdateKitchenItem serves updateKitchenItem.
func (s *Server) UpdateKitchenItem(ctx context.Context, r UpdateKitchenItemRequestObject) (UpdateKitchenItemResponseObject, error) {
	b := r.Body
	err := s.svc.UpdateStock(ctx, deref(r.Params.IdempotencyKey), r.Id, StockEdit{
		Amount: b.Amount, Unit: b.Unit, Portions: b.Portions, Level: (*string)(b.Level), Low: b.Low, UsedUp: b.UsedUp,
	})
	return UpdateKitchenItem204Response{}, err
}

func deref[T any](p *T) T {
	if p == nil {
		var zero T
		return zero
	}
	return *p
}

func toAdded(items []AddedItem) []Added {
	out := make([]Added, len(items))
	for i, a := range items {
		out[i] = Added{Id: a.ID, Name: a.Name}
	}
	return out
}

func toDate(t *time.Time) *openapi_types.Date {
	if t == nil {
		return nil
	}
	return &openapi_types.Date{Time: *t}
}
